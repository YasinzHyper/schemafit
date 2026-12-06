import { displayPointer, joinPointer } from "../pointer.js";
import { findRecursiveRefs, inlinableRef, isLocalRef, refOnly } from "../refs.js";
import type {
  JsonSchema,
  Provider,
  RequestRule,
  RequestSchema,
  Rule,
  RuleMeta,
  SchemaFix,
  SchemaNode,
} from "../types.js";
import { isJsonSchema } from "../walk.js";
import {
  additionalPropertiesFalse,
  allowedFormats,
  forbiddenKeywords,
  moveToDescription,
  noOneOf as noOneOfRule,
  optionalFix,
} from "./shared.js";

const DOCS = "https://platform.claude.com/docs/en/build-with-claude/structured-outputs";
const LIMITATIONS = `${DOCS}#json-schema-limitations`;
const COMPLEXITY = `${DOCS}#schema-complexity-limits`;
const INVALID_OUTPUTS = `${DOCS}#invalid-outputs`;
const SDK_TRANSFORM = `${DOCS}#how-sdk-transformation-works`;
const VERIFIED = "2026-12-04";

const MAX_STRICT_TOOLS = 20;
const MAX_OPTIONAL_PARAMETERS = 24;
const MAX_UNION_PARAMETERS = 16;

const SUPPORTED_FORMATS = [
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
];

function meta(
  name: string,
  rest: Omit<RuleMeta, "id" | "provider" | "source" | "verified"> & { source?: string },
): RuleMeta {
  return { id: `anthropic/${name}`, provider: "anthropic", source: LIMITATIONS, verified: VERIFIED, ...rest };
}

const noRecursion: Rule = {
  ...meta("no-recursive-schemas", {
    severity: "error",
    summary: "Recursive schemas are not supported.",
  }),
  check(ctx) {
    for (const { path, ref } of findRecursiveRefs(ctx.root)) {
      ctx.report({
        path,
        message: `"$ref": "${ref}" makes the schema recursive.`,
        hint: "Unroll the recursion to a fixed depth, or flatten the tree into a list of nodes with parent ids.",
      });
    }
  },
};

const noExternalRef: Rule = {
  ...meta("no-external-ref", {
    severity: "error",
    summary: 'External "$ref"s are not supported.',
  }),
  check(ctx) {
    for (const node of ctx.nodes) {
      const ref = node.schema.$ref;
      if (typeof ref !== "string" || isLocalRef(ref)) continue;
      ctx.report({
        path: node.path,
        message: `"$ref": "${ref}" points outside this document.`,
        hint: 'Inline the referenced schema under "$defs" and reference it as "#/$defs/<name>".',
      });
    }
  },
};

const enumPrimitives: Rule = {
  ...meta("enum-primitives", {
    severity: "error",
    summary: "Enum values must be strings, numbers, booleans, or null.",
  }),
  check(ctx) {
    for (const node of ctx.nodes) {
      const values = node.schema.enum;
      if (!Array.isArray(values)) continue;
      if (values.some((value) => typeof value === "object" && value !== null)) {
        ctx.report({
          path: node.path,
          message: "Enum contains object or array values.",
          hint: 'Model each variant as an object schema under "anyOf", or enumerate a string key instead.',
        });
      }
    }
  },
};

const MOVES_TO_DESCRIPTION =
  "The fix is the one the Anthropic SDKs apply when they transform a schema: remove the keyword and add the " +
  'constraint to "description". The docs\' example appends {minimum: 100} to the description; the fix states it ' +
  'in words instead, "Must be at least 100.", so it reads as an instruction to the model. The constraint then only ' +
  "holds as far as the model honours it, so keep validating the response against your original schema. The " +
  `transformation is documented at ${SDK_TRANSFORM}.`;

const noNumericConstraints = forbiddenKeywords(
  meta("no-numeric-constraints", {
    severity: "error",
    summary: "Numerical constraints (minimum, maximum, multipleOf, ...) are not supported.",
    fixable: true,
    notes: MOVES_TO_DESCRIPTION,
  }),
  ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
  (keyword, node) => ({
    message: `Numerical constraint "${keyword}" is not supported.`,
    hint: `Remove "${keyword}", state the range in "description", and validate the value in your code.`,
    ...optionalFix(moveToDescription(keyword, node.schema)),
  }),
);

const noStringLength = forbiddenKeywords(
  meta("no-string-length", {
    severity: "error",
    summary: "String length constraints (minLength, maxLength) are not supported.",
    fixable: true,
    notes: MOVES_TO_DESCRIPTION,
  }),
  ["minLength", "maxLength"],
  (keyword, node) => ({
    message: `String constraint "${keyword}" is not supported.`,
    hint: `Remove "${keyword}", state the limit in "description", and validate the value in your code.`,
    ...optionalFix(moveToDescription(keyword, node.schema)),
  }),
);

const arrayConstraints: Rule = {
  ...meta("array-constraints", {
    severity: "error",
    summary: 'The only supported array constraint is "minItems" of 0 or 1.',
    fixable: true,
    notes: `${MOVES_TO_DESCRIPTION} "minItems" is lowered to 1 instead of being removed, because 0 and 1 are supported.`,
  }),
  check(ctx) {
    for (const node of ctx.nodes) {
      const { minItems } = node.schema;
      if (minItems !== undefined && minItems !== 0 && minItems !== 1) {
        ctx.report({
          path: node.path,
          message: `"minItems": ${JSON.stringify(minItems)} is not supported; only 0 and 1 are.`,
          hint: 'Use "minItems": 1 and state the real minimum in "description".',
          // Only a minimum above 1 can be lowered to 1; anything else would loosen the schema.
          ...optionalFix(
            typeof minItems === "number" && minItems > 1 ? moveToDescription("minItems", node.schema, 1) : null,
          ),
        });
      }
      for (const keyword of ["maxItems", "uniqueItems"]) {
        if (keyword in node.schema) {
          ctx.report({
            path: node.path,
            message: `Array constraint "${keyword}" is not supported.`,
            hint: `Remove "${keyword}", state the constraint in "description", and validate in your code.`,
            ...optionalFix(moveToDescription(keyword, node.schema)),
          });
        }
      }
    }
  },
};

/**
 * The branches of every `allOf` that holds two or more schemas, by path, each with the number of
 * schemas beside it. The docs list `allOf` among the supported features, and as unsupported only
 * "`allOf` with two or more schemas when one of them directly contains `$ref`, `anyOf`, or
 * `allOf`", so the one schema of an `allOf` of one may contain any of them.
 */
function sharedAllOfBranches(nodes: readonly SchemaNode[]): Map<string, number> {
  const branches = new Map<string, number>();
  for (const { schema, path } of nodes) {
    const { allOf } = schema;
    if (!Array.isArray(allOf) || allOf.length < 2) continue;
    allOf.forEach((_, index) => branches.set(joinPointer(path, "allOf", index), allOf.length));
  }
  return branches;
}

/** What one of the schemas of an `allOf` of two or more may not directly contain. */
const NESTED_KEYWORDS = ["$ref", "anyOf", "allOf"];

const ALLOF_SCOPE =
  'The docs list as unsupported an "allOf" "with two or more schemas when one of them directly contains $ref, ' +
  'anyOf, or allOf", and "allOf" itself as supported, so the schema of an "allOf" of one is not reported, and ' +
  "neither is a keyword deeper inside a branch than the branch itself, under its properties or items.";

/**
 * The definition a bare `$ref` branch names, put in the branch's place. The docs list `allOf`
 * itself among the supported features and single out only an `allOf` of several schemas one of
 * which contains a `$ref`, so inlining is the whole fix: the `allOf` stays where it is, with one
 * fewer reference in it.
 * That is narrower than the merge `openai/unsupported-composition` attaches, which has to
 * dissolve the `allOf` as well because OpenAI supports neither half.
 *
 * Returns null when there is nothing safe to inline: a branch carrying a `$ref` beside other
 * keywords, where inlining would have to intersect the definition with those keywords; an
 * external or unresolvable `$ref`; a definition that refers back to itself, which cannot be
 * inlined at all; and a definition that itself holds one of `NESTED_KEYWORDS`, which would leave
 * a branch the docs reject just the same. `anthropic/no-external-ref` and
 * `anthropic/no-recursive-schemas` report the second and third in their own right.
 */
function inlineRefBranch(root: JsonSchema, branch: JsonSchema): SchemaFix | null {
  const ref = refOnly(branch);
  if (ref === null) return null;
  const resolved = inlinableRef(root, ref);
  if (!resolved || NESTED_KEYWORDS.some((keyword) => keyword in resolved.schema)) return null;

  const copied = resolved.shared ? ", as a copy, because the schema references it elsewhere too" : "";
  return {
    title: `Inline ${ref} into the "allOf" branch${copied}.`,
    // The branch may have been rewritten since the finding was reported.
    rewrite: (schema) => (refOnly(schema) === ref ? (inlinableRef(root, ref)?.schema ?? schema) : schema),
    prunes: [resolved.path],
  };
}

const allOfRef: Rule = {
  ...meta("allof-ref", {
    severity: "error",
    summary: 'An "allOf" of two or more schemas may not have one that contains "$ref".',
    fixable: true,
    notes:
      `${ALLOF_SCOPE} The fix puts the definition in the branch's place, which is all this takes: "allOf" is a ` +
      'supported keyword, so it stays. A definition other subschemas reference too is copied rather than moved, ' +
      'and the fix title says so; one the inlining leaves with no references at all is removed, together with the ' +
      '"$defs" map it empties. A branch that carries a "$ref" beside other keywords is reported without a fix, ' +
      "because inlining would have to intersect the definition with those keywords, and so is a \"$ref\" that " +
      "cannot be resolved, that names a definition referring back to itself, or that names one holding a " +
      '"$ref", "anyOf", or "allOf" of its own, which would leave a branch the docs reject just the same.',
  }),
  check(ctx) {
    const branches = sharedAllOfBranches(ctx.nodes);
    for (const node of ctx.nodes) {
      const schemas = branches.get(node.path);
      if (schemas === undefined || !("$ref" in node.schema)) continue;
      const fix = inlineRefBranch(ctx.root, node.schema);
      ctx.report({
        path: node.path,
        message: `"$ref" in an "allOf" of ${schemas} schemas is not supported.`,
        hint: 'Inline the referenced schema into the "allOf" branch.',
        ...(fix ? { fix } : {}),
      });
    }
  },
};

const NESTED_COMPOSITION_HINTS: Record<string, string> = {
  anyOf:
    'Replace the "allOf" with an "anyOf" whose options each merge one of these alternatives with the other branches.',
  allOf: 'List the nested "allOf" schemas in the outer "allOf" directly, or merge them into one schema.',
};

const allOfNestedComposition: Rule = {
  ...meta("allof-nested-composition", {
    severity: "error",
    summary: 'An "allOf" of two or more schemas may not have one that contains "anyOf" or "allOf".',
    notes:
      `${ALLOF_SCOPE} anthropic/allof-ref reports the "$ref" this sentence also names. No fix is attached: ` +
      'merging the other branches into every option of an "anyOf" multiplies them, and a nested "allOf" lifted ' +
      'into the outer one may well bring a "$ref" or an "anyOf" up with it.',
  }),
  check(ctx) {
    const branches = sharedAllOfBranches(ctx.nodes);
    for (const node of ctx.nodes) {
      const schemas = branches.get(node.path);
      if (schemas === undefined) continue;
      for (const keyword of ["anyOf", "allOf"]) {
        if (!(keyword in node.schema)) continue;
        ctx.report({
          path: node.path,
          message: `"${keyword}" in an "allOf" of ${schemas} schemas is not supported.`,
          hint: NESTED_COMPOSITION_HINTS[keyword],
        });
      }
    }
  },
};

/**
 * The keywords the docs name as not supported in the same schema object as an `anyOf`:
 * "keywords such as `type` or `properties` (annotations such as `title` and `description`
 * are fine)". Only the two named are certain, so only they hold the `oneOf` rename back.
 */
const NOT_BESIDE_ANY_OF = ["type", "properties"];

const noOneOf = noOneOfRule(
  meta("no-one-of", {
    severity: "error",
    summary: '"oneOf" is not supported; use "anyOf" instead.',
    fixable: true,
    notes:
      'The docs list "oneOf" as not supported and say to use "anyOf" instead. The fix renames it, which widens ' +
      "the union from exactly one matching branch to at least one; make the branches mutually exclusive if that " +
      'matters. The same list rejects an "anyOf" in the same schema object as "type" or "properties", so a ' +
      '"oneOf" beside either is not renamed into a schema the API rejects as well: the hint says to move them ' +
      'into each branch first. A schema that already has an "anyOf" of its own is left to be merged by hand.',
  }),
  NOT_BESIDE_ANY_OF,
);

const noNot = forbiddenKeywords(
  meta("no-not", {
    severity: "error",
    summary: '"not" is not supported.',
    notes:
      'The docs list "not" as not supported. No fix is attached, because dropping it would let through the ' +
      "values it excluded, and there is no general way to say the same thing positively.",
  }),
  ["not"],
  () => ({
    message: '"not" is not supported.',
    hint: 'List the values that are allowed with "enum" or "anyOf", or state the exclusion in "description" and check it in your code.',
  }),
);

/** Regex constructs the docs list as unsupported, found by a single left-to-right scan. */
export function unsupportedRegexFeatures(pattern: string): string[] {
  const found = new Set<string>();
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    const next = pattern[i + 1];

    if (char === "\\") {
      if (next !== undefined && !inClass) {
        if (/[1-9]/.test(next) || next === "k") found.add("backreference");
        if (next === "b" || next === "B") found.add(`word boundary (\\${next})`);
      }
      i++; // skip the escaped character
    } else if (inClass) {
      if (char === "]") inClass = false;
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(" && next === "?") {
      const lookaround = /^\(\?<?[=!]/.exec(pattern.slice(i, i + 4));
      if (lookaround) found.add(`${lookaround[0].includes("<") ? "lookbehind" : "lookahead"} assertion`);
    }
  }

  return [...found];
}

const regexFeatures: Rule = {
  ...meta("regex-features", {
    severity: "error",
    summary: 'Patterns may not use backreferences, lookahead/lookbehind, or word boundaries.',
  }),
  check(ctx) {
    for (const node of ctx.nodes) {
      const { pattern } = node.schema;
      if (typeof pattern !== "string") continue;
      const features = unsupportedRegexFeatures(pattern);
      if (features.length === 0) continue;
      ctx.report({
        path: node.path,
        message: `Pattern uses unsupported regex features: ${features.join(", ")}.`,
        hint: "Rewrite the pattern with plain groups, character classes, and simple quantifiers.",
      });
    }
  },
};

/** Meta for a rule that measures the request rather than one schema. */
function requestMeta(
  name: string,
  rest: Omit<RuleMeta, "id" | "provider" | "source" | "verified" | "scope"> & { source?: string },
): RuleMeta & { scope: "request" } {
  return { ...meta(name, rest), scope: "request" };
}

/** Properties a schema leaves out of "required", which is what the docs count as optional. */
function optionalParameters(nodes: readonly SchemaNode[]): number {
  let count = 0;
  for (const { schema } of nodes) {
    if (!isJsonSchema(schema.properties)) continue;
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    count += Object.keys(schema.properties).filter((key) => !required.has(key)).length;
  }
  return count;
}

/** Properties whose type is a union: an "anyOf", or a type array such as ["string", "null"]. */
function unionParameters(nodes: readonly SchemaNode[]): number {
  return nodes.filter(
    ({ schema, parentKeyword }) => parentKeyword === "properties" && ("anyOf" in schema || Array.isArray(schema.type)),
  ).length;
}

/** What each schema contributed to a total, for the message: `create_ticket 8, #/text/format 3`. */
function contributions(counted: readonly { schema: RequestSchema; count: number }[]): string {
  return counted
    .filter(({ count }) => count > 0)
    .map(({ schema, count }) => `${schema.name ?? displayPointer(schema.pointer)} ${count}`)
    .join(", ");
}

/**
 * A limit the docs give as a total across the strict schemas of one request. Each schema's count
 * is added up and the message names what every one of them contributed, because no single schema
 * has to look complex for the total to be over: "if you have 4 strict tools with 6 optional
 * parameters each, you'll reach the 24-parameter limit even though no single tool seems complex".
 */
function requestTotal(options: {
  name: string;
  limit: number;
  /** Plural noun for what is counted, as the message and the summary spell it. */
  noun: string;
  summary: string;
  hint: string;
  notes: string;
  count(schema: RequestSchema): number;
}): RequestRule {
  const { name, limit, noun, summary, hint, notes, count } = options;
  return {
    ...requestMeta(name, { severity: "error", source: COMPLEXITY, summary, notes }),
    check(ctx) {
      const counted = ctx.schemas.map((schema) => ({ schema, count: count(schema) }));
      const total = counted.reduce((sum, entry) => sum + entry.count, 0);
      if (total <= limit) return;
      // A request of one schema is what a schema file is, and it reads as it always has.
      const one = counted.length === 1;
      const subject = one ? "The schema has" : `The request's ${counted.length} strict schemas have`;
      const breakdown = one ? "" : ` (${contributions(counted)})`;
      ctx.report({
        path: "",
        message: `${subject} ${total} ${noun}; the request-wide limit is ${limit}${breakdown}.`,
        hint,
      });
    },
  };
}

const strictToolsLimit: RequestRule = {
  ...requestMeta("strict-tools-limit", {
    severity: "error",
    source: COMPLEXITY,
    summary: `At most ${MAX_STRICT_TOOLS} tools of a request may set "strict": true.`,
    notes:
      'Only a tool that carries "strict": true is counted, because the docs say non-strict tools do not count ' +
      "toward this limit. A request whose tools say nothing about strictness therefore never trips it, however " +
      "many of them it declares.",
  }),
  check(ctx) {
    const strict = ctx.schemas.filter(({ kind, strict: flag }) => kind === "tool" && flag === true);
    if (strict.length <= MAX_STRICT_TOOLS) return;
    ctx.report({
      path: "",
      message: `The request declares ${strict.length} tools with "strict": true; the limit is ${MAX_STRICT_TOOLS}.`,
      hint:
        "Set strict only on the tools where a schema violation causes real problems, or split the tools " +
        "across requests.",
    });
  },
};

const optionalParametersLimit = requestTotal({
  name: "optional-parameters-limit",
  limit: MAX_OPTIONAL_PARAMETERS,
  noun: "optional parameters",
  summary: `At most ${MAX_OPTIONAL_PARAMETERS} optional parameters across all strict schemas of a request.`,
  hint: 'List more properties in "required". Each optional parameter roughly doubles part of the compiled grammar.',
  notes:
    "The limit is a total across every strict tool schema and output schema of one request, so a file that holds " +
    'a whole request body is measured as a whole. A tool that sets "strict": false is left out; one that says ' +
    "nothing is counted, as is a file that holds nothing but a schema.",
  count: ({ nodes }) => optionalParameters(nodes),
});

const unionParametersLimit = requestTotal({
  name: "union-parameters-limit",
  limit: MAX_UNION_PARAMETERS,
  noun: "parameters with union types",
  summary: `At most ${MAX_UNION_PARAMETERS} parameters may use anyOf or type arrays across all strict schemas of a request.`,
  hint: "Replace nullable unions with required fields, or split the schemas across requests.",
  notes:
    "The limit is a total across every strict schema of one request, counted the same way as " +
    "anthropic/optional-parameters-limit. The docs single these out as especially expensive, because they create " +
    "exponential compilation cost.",
  count: ({ nodes }) => unionParameters(nodes),
});

/**
 * The string values a schema offers as alternatives to one another, each with the place it is
 * spelled: the schema's own `enum`, and the `const` or `enum` of each branch of its `anyOf`,
 * a union of literals spelled one branch per value.
 */
function alternatives(schema: JsonSchema): { value: string; source: number }[] {
  const found: { value: string; source: number }[] = [];
  const add = (values: unknown, source: number) => {
    if (!Array.isArray(values)) return;
    for (const value of values) if (typeof value === "string") found.push({ value, source });
  };
  add(schema.enum, -1);
  if (Array.isArray(schema.anyOf)) {
    schema.anyOf.forEach((branch, index) => {
      if (!isJsonSchema(branch)) return;
      if (typeof branch.const === "string") found.push({ value: branch.const, source: index });
      add(branch.enum, index);
    });
  }
  return found;
}

const enumCasing: Rule = {
  ...meta("enum-casing", {
    severity: "warn",
    source: INVALID_OUTPUTS,
    summary: "Enum or const values that differ only in capitalization can be returned with the wrong casing.",
    notes:
      'The docs say structured outputs "don\'t guarantee the capitalization of string enum and const values", ' +
      "that the response then completes with no error, and that values differing only in capitalization should " +
      'be avoided. The rule reports exactly that case: two spellings of one value in an "enum", or across the ' +
      '"const" and "enum" branches of one "anyOf". It is a warning because the schema is accepted; the casing ' +
      "drift can affect any string value, so compare enum values case-insensitively in your code either way.",
  }),
  check(ctx) {
    for (const node of ctx.nodes) {
      const bySpelling = new Map<string, { spellings: Set<string>; sources: Set<number> }>();
      for (const { value, source } of alternatives(node.schema)) {
        const group = bySpelling.get(value.toLowerCase()) ?? { spellings: new Set(), sources: new Set() };
        group.spellings.add(value);
        group.sources.add(source);
        bySpelling.set(value.toLowerCase(), group);
      }

      for (const { spellings, sources } of bySpelling.values()) {
        if (spellings.size < 2) continue;
        // Spellings that all sit in one branch's "enum" are reported at that branch.
        if (sources.size === 1 && !sources.has(-1)) continue;
        const listed = [...spellings].map((v) => JSON.stringify(v)).join(", ");
        ctx.report({
          path: node.path,
          message: `${sources.has(-1) && sources.size === 1 ? "Enum values" : '"anyOf" values'} differ only in capitalization: ${listed}.`,
          hint: "Make the values distinct beyond casing; the model may return either spelling.",
        });
      }
    }
  },
};

export const anthropic: Provider = {
  id: "anthropic",
  name: "Anthropic",
  mode: "Structured outputs (output_config.format and strict tool use)",
  rules: [
    additionalPropertiesFalse(
      meta("additional-properties-false", {
        severity: "error",
        summary: 'Every object must set "additionalProperties": false.',
      }),
    ),
    noRecursion,
    noExternalRef,
    enumPrimitives,
    noNumericConstraints,
    noStringLength,
    arrayConstraints,
    allowedFormats(
      meta("unsupported-format", {
        severity: "error",
        summary: 'String "format" must be one of the documented formats.',
        fixable: true,
        notes:
          'The fix removes "format" and states what it required in "description", so the requirement still reaches ' +
          "the model as words. It is what the Anthropic SDKs do when they transform a schema: they filter string " +
          "formats to the supported list and put what the API cannot enforce into the description " +
          `(${SDK_TRANSFORM}). Nothing checks the format any more, so validate the field in your code.`,
      }),
      SUPPORTED_FORMATS,
    ),
    allOfRef,
    allOfNestedComposition,
    noOneOf,
    noNot,
    regexFeatures,
    enumCasing,
  ],
  requestRules: [strictToolsLimit, optionalParametersLimit, unionParametersLimit],
};
