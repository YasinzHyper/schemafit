import { joinPointer } from "../pointer.js";
import { inlinableRef, refOnly, resolveLocalRef } from "../refs.js";
import type { JsonSchema, Provider, Rule, RuleMeta } from "../types.js";
import { children, isJsonSchema, isObjectSchema, typesOf } from "../walk.js";
import { additionalPropertiesFalse, allowedFormats, forbiddenKeywords, noOneOf as noOneOfRule } from "./shared.js";

const SOURCE = "https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas";
const VERIFIED = "2026-12-26";

const MAX_NESTING_LEVELS = 10;
/** For the root schema and for each definition, which the docs limit separately. */
const MAX_PROPERTIES = 5000;
const MAX_TOTAL_ENUM_VALUES = 1000;
const LARGE_ENUM_THRESHOLD = 250;
const LARGE_ENUM_MAX_CHARS = 15_000;
const MAX_STRING_BUDGET = 120_000;

/** The length of a string in Unicode code points, the unit the docs measure the string limits in. */
function codePoints(value: string): number {
  return Array.from(value).length;
}

const SUPPORTED_FORMATS = [
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "ipv4",
  "ipv6",
  "uuid",
];

function meta(name: string, rest: Omit<RuleMeta, "id" | "provider" | "source" | "verified">): RuleMeta {
  return { id: `openai/${name}`, provider: "openai", source: SOURCE, verified: VERIFIED, ...rest };
}

/** The property the root is wrapped in, when it is not an object itself. */
export const WRAPPER_KEY = "result";

/** Keywords that describe the document rather than what it accepts, and so stay at the root. */
const DOCUMENT_KEYWORDS = ["$schema", "$id"];
const DEFINITION_KEYWORDS = ["$defs", "definitions"];
/** The keywords a wrapped root keeps, where everything else moves inside the wrapper. */
export const UNWRAPPED_KEYWORDS: readonly string[] = [...DOCUMENT_KEYWORDS, ...DEFINITION_KEYWORDS];

/**
 * The root schema as the single required property of a strict object, which is the shape
 * the docs ask for. Definitions stay at the root, so `#/$defs/...` references still resolve;
 * everything the root said about the value it accepts moves inside, where it still says it.
 * Returns null when there is nothing to wrap — a root that carries only definitions.
 */
function wrappedRoot(schema: JsonSchema): JsonSchema | null {
  const before: JsonSchema = {};
  const after: JsonSchema = {};
  const inner: JsonSchema = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (DOCUMENT_KEYWORDS.includes(keyword)) before[keyword] = value;
    else if (DEFINITION_KEYWORDS.includes(keyword)) after[keyword] = value;
    else inner[keyword] = value;
  }
  if (Object.keys(inner).length === 0) return null;

  return {
    ...before,
    type: "object",
    properties: { [WRAPPER_KEY]: inner },
    required: [WRAPPER_KEY],
    additionalProperties: false,
    ...after,
  };
}

const rootObject: Rule = {
  ...meta("root-object", {
    severity: "error",
    summary: "The root schema must be an object and must not use anyOf.",
    fixable: true,
    notes:
      `The fix wraps the root in an object with one required property, "${WRAPPER_KEY}", and the model then ` +
      `returns { "${WRAPPER_KEY}": ... } instead of the bare value, so the code that reads the response has to ` +
      "unwrap it. Definitions stay at the root, where references to them keep resolving. A root that carries " +
      "nothing but definitions has nothing to wrap and is reported without a fix.",
  }),
  check(ctx) {
    const wrapped = wrappedRoot(ctx.root);
    const fix = wrapped
      ? {
          fix: {
            title: `Wrap the root in an object with one property, "${WRAPPER_KEY}".`,
            rewrite: (schema: JsonSchema) => wrappedRoot(schema) ?? schema,
          },
        }
      : {};

    if ("anyOf" in ctx.root) {
      ctx.report({
        path: "",
        message: 'The root schema uses "anyOf". The root must be a plain object.',
        hint: 'Wrap the union in an object: { "type": "object", "properties": { "result": { "anyOf": [...] } } }.',
        ...fix,
      });
    } else if (!typesOf(ctx.root).includes("object")) {
      ctx.report({
        path: "",
        message: 'The root schema must have "type": "object".',
        hint: "Wrap arrays, unions, and primitives in an object property.",
        ...fix,
      });
    }
  },
};

/** The JSON Schema type of an `enum` or `const` value, or undefined for null, an object, or an array. */
function scalarType(value: unknown): string | undefined {
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return undefined;
}

/**
 * The one type all of `values` have, or undefined when they have none in common. An integer is a
 * number too, so integers and other numbers share "number".
 */
function sharedType(values: readonly unknown[]): string | undefined {
  const types = new Set(values.map(scalarType));
  if (types.size === 0 || types.has(undefined)) return undefined;
  if (types.size === 1) return [...types][0];
  return types.size === 2 && types.has("integer") && types.has("number") ? "number" : undefined;
}

/** `schema` with its `key` entry replaced by `entries`, where `key` stood. */
function replaceEntry(schema: JsonSchema, key: string, entries: JsonSchema): JsonSchema {
  const replaced: JsonSchema = {};
  for (const [name, value] of Object.entries(schema)) {
    if (name === key) Object.assign(replaced, entries);
    else replaced[name] = value;
  }
  return replaced;
}

/**
 * The same schema, also accepting null. This is how the docs keep a field optional
 * under strict mode: "To represent an optional value, keep the key in `required` and allow
 * `null` as a value."
 * A schema with nothing to extend — an empty schema, an `enum` whose values share no type —
 * is returned unchanged, because there is no documented way to make it nullable.
 *
 * An `enum` beside the type gains `null` as well. It still applies beside a `type` array, so
 * `{ "type": ["string", "null"], "enum": ["F", "C"] }` allows "F" and "C" and nothing else to
 * a JSON Schema validator. The docs say to list it in both places: "Include `"null"` in the
 * `type` array and `null` in the `enum` array."
 *
 * Every `enum` in the docs sits beside a `type`, so a bare one is given the type its values
 * share. A `const` is written as the `enum` of one value it stands for, which is how the docs
 * spell a literal (`"status": { "type": "string", "enum": ["success"] }`), because `null` cannot
 * be added to a `const`. Only a scalar `const` is: one holding an object or an array has entries
 * of its own, which would move to a different place inside the `enum`.
 */
function nullable(schema: JsonSchema): JsonSchema {
  const types = typesOf(schema);
  if (types.includes("null")) return schema;

  if ("const" in schema) {
    const type = scalarType(schema.const);
    if (type === undefined || "enum" in schema) return schema;
    const literal = { enum: [schema.const, null] };
    if (types.length > 0) return replaceEntry({ ...schema, type: [...types, "null"] }, "const", literal);
    return replaceEntry(schema, "const", { type: [type, "null"], ...literal });
  }

  if (types.length > 0) {
    const widened: JsonSchema = { ...schema, type: [...types, "null"] };
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) widened.enum = [...schema.enum, null];
    return widened;
  }

  if (Array.isArray(schema.enum)) {
    const type = sharedType(schema.enum);
    if (type === undefined) return schema;
    return replaceEntry(schema, "enum", { type: [type, "null"], enum: [...schema.enum, null] });
  }

  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf;
    if (branches.some((branch) => isJsonSchema(branch) && typesOf(branch).includes("null"))) return schema;
    return { ...schema, anyOf: [...branches, { type: "null" }] };
  }

  // A $ref cannot carry a type of its own, so the union goes around it, where the $ref stood.
  // An "anyOf" that is not a list is left alone rather than written over.
  if (typeof schema.$ref === "string" && !("anyOf" in schema)) {
    return replaceEntry(schema, "$ref", { anyOf: [{ $ref: schema.$ref }, { type: "null" }] });
  }

  return schema;
}

/** The properties of `schema` that are not listed in its `required`, in declaration order. */
function unrequired(schema: JsonSchema): string[] {
  if (!isJsonSchema(schema.properties)) return [];
  const listed = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.keys(schema.properties).filter((key) => !listed.has(key));
}

const allRequired: Rule = {
  ...meta("all-required", {
    severity: "error",
    summary: 'Every key in "properties" must be listed in "required".',
    notes:
      'The fix keeps a property optional the way the docs do, by letting it be null: a "type" gains "null", an ' +
      '"anyOf" gains a { "type": "null" } branch, and a "$ref" is wrapped in an "anyOf" with one. An "enum" beside ' +
      'the type gains null too, as the docs ask ("Include \\"null\\" in the type array and null in the enum ' +
      'array"), because the enum still applies beside a "type" array and would otherwise rule null out. Every ' +
      'enum in the docs sits beside a "type", so a bare "enum" is given the type its values share. A "const" is ' +
      'written as the "enum" of one value it stands for, the way the docs spell a literal, since null cannot be ' +
      'added to a "const". A property with no type to extend or derive, such as an "enum" whose values share ' +
      'none or a "const" holding an object, is required as it is, and the fix title names only the properties it ' +
      "made nullable.",
  }),
  fixable: true,
  check(ctx) {
    for (const node of ctx.nodes) {
      const properties = node.schema.properties;
      if (!isJsonSchema(properties)) continue;
      const missing = unrequired(node.schema);
      if (missing.length === 0) continue;

      // Naming the keys the fix can keep optional keeps its title true to what it does.
      const made: Array<{ key: string; before: JsonSchema; after: JsonSchema }> = [];
      for (const key of missing) {
        const before = properties[key];
        if (!isJsonSchema(before)) continue;
        const after = nullable(before);
        if (after !== before) made.push({ key, before, after });
      }
      const pick = (test: (before: JsonSchema, after: JsonSchema) => boolean): string[] =>
        made.filter(({ before, after }) => test(before, after)).map(({ key }) => key);
      const nullified = pick(() => true);
      const enums = pick((before, after) => after.enum !== before.enum);
      const literals = pick((before, after) => "const" in before && !("const" in after));
      const typeless = pick((before, after) => typesOf(before).length === 0 && typesOf(after).length > 0);
      const wrapped = pick((before, after) => "$ref" in before && !("$ref" in after));

      const typed = nullified.length > 0 ? `, and "null" to the type of ${nullified.join(", ")}` : "";
      const listed = enums.length > 0 ? `, and to the enum of ${enums.join(", ")}` : "";
      const how = [
        literals.length > 0 ? `writing the "const" of ${literals.join(", ")} as an "enum"` : "",
        typeless.length > 0 ? `typing ${typeless.join(", ")} by ${typeless.length === 1 ? "its" : "their"} values` : "",
      ].filter((part) => part !== "");
      const tail = how.length > 0 ? `, ${how.join(" and ")}` : "";

      ctx.report({
        path: node.path,
        message: `Properties missing from "required": ${missing.join(", ")}.`,
        hint: 'Add them to "required". To keep a field optional, make it nullable: "type": ["string", "null"].',
        fix: {
          title: `Add ${missing.join(", ")} to "required"${typed}${listed}${tail}.`,
          // A comment on a "const" goes with it to the "enum" it becomes, and one on a "$ref" to
          // the first branch of the "anyOf" it is wrapped in.
          renames: [
            ...literals.map((key) => [joinPointer("", "properties", key, "const"), joinPointer("", "properties", key, "enum")] as const),
            ...wrapped.map((key) => [joinPointer("", "properties", key, "$ref"), joinPointer("", "properties", key, "anyOf", "0", "$ref")] as const),
          ],
          rewrite(schema) {
            const current = schema.properties;
            if (!isJsonSchema(current)) return schema;
            const absent = unrequired(schema);
            if (absent.length === 0) return schema;

            const rewritten: JsonSchema = { ...current };
            for (const key of absent) {
              const property = current[key];
              if (isJsonSchema(property)) rewritten[key] = nullable(property);
            }
            const listed = Array.isArray(schema.required) ? schema.required : [];
            return { ...schema, properties: rewritten, required: [...listed, ...absent] };
          },
        },
      });
    }
  },
};

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The two property maps as one, or null when both define the same key differently. */
function mergeProperties(left: unknown, right: unknown): JsonSchema | null {
  if (!isJsonSchema(left) || !isJsonSchema(right)) return null;
  const merged: JsonSchema = { ...left };
  for (const [key, value] of Object.entries(right)) {
    if (key in merged && !same(merged[key], value)) return null;
    merged[key] = value;
  }
  return merged;
}

/**
 * The two `type` declarations as one: the types both accept, in the order the first lists them.
 * Returns null when they accept nothing in common, because an `allOf` of a string and a number
 * matches no instance at all and there is no single type that says so.
 */
function mergeTypes(left: unknown, right: unknown): string | string[] | null {
  const wanted = typesOf({ type: right });
  const kept = typesOf({ type: left }).filter((type) => wanted.includes(type));
  if (kept.length === 0) return null;
  return kept.length === 1 ? (kept[0] as string) : kept;
}

/**
 * The two `enum` lists as one: the values both allow, in the order the first lists them.
 * Returns null when no value is allowed by both, which is again an `allOf` nothing matches.
 */
function mergeEnums(left: unknown, right: unknown): unknown[] | null {
  if (!Array.isArray(left) || !Array.isArray(right)) return null;
  const kept = left.filter((value) => right.some((other) => same(value, other)));
  return kept.length === 0 ? null : kept;
}

/**
 * Keywords whose intersection is simply the tighter of the two bounds: the larger lower bound,
 * the smaller upper bound. Draft-04 spells `exclusiveMinimum` and `exclusiveMaximum` as booleans,
 * which are not bounds to compare, so a non-numeric value on either side stops the merge.
 */
const TIGHTER_BOUND: Record<string, "larger" | "smaller"> = {
  minimum: "larger",
  exclusiveMinimum: "larger",
  minLength: "larger",
  minItems: "larger",
  maximum: "smaller",
  exclusiveMaximum: "smaller",
  maxLength: "smaller",
  maxItems: "smaller",
};

/** A `$ref` branch the fix replaced with the definition it names. */
interface InlinedRef {
  ref: string;
  /** JSON Pointer to the definition, so the fix can name what it may orphan. */
  path: string;
  /** True when other subschemas reference the definition too, so the original has to stay. */
  shared: boolean;
}

/**
 * The branches of `allOf`, with a branch that is nothing but a `$ref` replaced by the
 * definition it names. Returns null when there is nothing to merge, when a `$ref` branch names
 * a definition that cannot be inlined, or when a branch carries a `$ref` beside other keywords.
 */
function allOfBranches(schema: JsonSchema, root: JsonSchema): { branches: JsonSchema[]; inlined: InlinedRef[] } | null {
  const raw = schema.allOf;
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const branches: JsonSchema[] = [];
  const inlined: InlinedRef[] = [];
  for (const branch of raw) {
    if (!isJsonSchema(branch)) return null;
    const ref = refOnly(branch);
    // A branch carrying a "$ref" beside other keywords is left alone: there is nothing to
    // inline, and merging would put the reference next to those keywords on one schema, which
    // the documented subset does not describe.
    if (ref === null && "$ref" in branch) return null;
    const resolved = ref === null ? { schema: branch, path: "", shared: false } : inlinableRef(root, ref);
    if (!resolved) return null;
    if (ref !== null) inlined.push({ ref, path: resolved.path, shared: resolved.shared });
    branches.push(resolved.schema);
  }
  return { branches, inlined };
}

/**
 * The clause a fix title uses for the `$ref` branches it put in place. A definition used
 * nowhere else is inlined; one that is shared is copied, which the title says outright,
 * because the original stays for the references the fix does not touch and the two are no
 * longer one definition. The title does not promise it stays for good: once the last
 * reference is inlined too, the engine prunes it.
 */
function describeInlined(inlined: readonly InlinedRef[]): string {
  const moved = inlined.filter((entry) => !entry.shared).map((entry) => entry.ref);
  const copied = inlined.filter((entry) => entry.shared).map((entry) => entry.ref);

  const clauses: string[] = [];
  if (moved.length > 0) clauses.push(`inlining ${moved.join(" and ")}`);
  if (copied.length > 0) {
    const them = copied.length === 1 ? "it" : "them";
    clauses.push(`copying ${copied.join(" and ")}, because the schema references ${them} elsewhere too`);
  }
  return clauses.length > 0 ? `, ${clauses.join(", and ")}` : "";
}

/**
 * The schema with its `allOf` merged into it: everything the host and every branch say, on one
 * schema. Objects contribute their properties and required keys, and anything else contributes
 * the constraint it declares, narrowed to what the branches agree on — the types and enum values
 * common to all of them, the tighter of two bounds. Returns null when the branches cannot be
 * merged without changing what the schema accepts: two of them constraining the same thing
 * differently, or a keyword whose intersection cannot be written as a single keyword.
 */
function mergedAllOf(schema: JsonSchema, branches: readonly JsonSchema[] | null): JsonSchema | null {
  if (!branches) return null;

  const { allOf: _merged, ...host } = schema;
  const merged: JsonSchema = {};
  for (const participant of [host, ...branches]) {
    for (const [keyword, value] of Object.entries(participant)) {
      const current = merged[keyword];
      if (current === undefined || same(current, value)) {
        merged[keyword] = value;
        continue;
      }
      switch (keyword) {
        case "properties": {
          const properties = mergeProperties(current, value);
          if (!properties) return null;
          merged.properties = properties;
          break;
        }
        case "required": {
          if (!Array.isArray(current) || !Array.isArray(value)) return null;
          merged.required = [...new Set([...current, ...value])];
          break;
        }
        case "description": {
          if (typeof current !== "string" || typeof value !== "string") return null;
          merged.description = `${current} ${value}`;
          break;
        }
        case "additionalProperties": {
          // The intersection of an open and a closed object is the closed one.
          if (current !== false && value !== false) return null;
          merged.additionalProperties = false;
          break;
        }
        case "type": {
          const type = mergeTypes(current, value);
          if (type === null) return null;
          merged.type = type;
          break;
        }
        case "enum": {
          const values = mergeEnums(current, value);
          if (!values) return null;
          merged.enum = values;
          break;
        }
        default: {
          const bound = TIGHTER_BOUND[keyword];
          if (!bound || typeof current !== "number" || typeof value !== "number") return null;
          merged[keyword] = bound === "larger" ? Math.max(current, value) : Math.min(current, value);
        }
      }
    }
  }
  return merged;
}

const unsupportedComposition = forbiddenKeywords(
  meta("unsupported-composition", {
    severity: "error",
    summary: "allOf, not, dependentRequired, dependentSchemas, if, then, and else are not supported.",
    fixable: true,
    notes:
      'Only "allOf" can be rewritten: the fix puts what the host and every branch say on one schema. Object ' +
      'branches contribute their properties, required keys, and descriptions; a branch that describes something ' +
      'else contributes its own constraint, narrowed to what the branches agree on — the types and enum values ' +
      'common to all of them, the larger of two lower bounds, the smaller of two upper bounds. A branch that is ' +
      'nothing but a "$ref" is inlined first, unless the definition it names refers back to itself, which cannot ' +
      "be inlined at all. A branch that carries a \"$ref\" beside other keywords is left alone, because there is " +
      "nothing to inline and the reference would end up next to those keywords. A definition other subschemas " +
      "also reference is copied rather than moved, and the fix title says so: the original stays for them, and the " +
      'two are no longer one definition. The alternative is worse, because an untouched "allOf" is an error no fix ' +
      "can resolve, while a copy only costs size, which the property, nesting, and string-size rules measure again " +
      "over the fixed schema. A definition the fix leaves with no references at all is removed, together with the " +
      '"$defs" map it empties, because an orphan is not free: its name counts toward the 120,000-code-point string ' +
      "budget and its properties toward the 5000-property limit each definition has. Merging widens an " +
      '"additionalProperties": false in a branch, which then no longer rejects the properties of its siblings — ' +
      "which is what a single strict object has to accept anyway. Branches that constrain the same thing " +
      'differently — two "pattern"s, two "format"s, two properties of the same name — are left to be merged by ' +
      'hand, as are branches with no type or enum value in common, which accept nothing at all. "not", ' +
      '"if"/"then"/"else", "dependentRequired", and "dependentSchemas" carry no fix, because dropping them would ' +
      "change what the schema accepts.",
  }),
  ["allOf", "not", "dependentRequired", "dependentSchemas", "if", "then", "else"],
  (keyword, node, ctx) => {
    if (keyword !== "allOf") {
      return {
        message: `"${keyword}" is not supported.`,
        hint: 'Model the alternatives with "anyOf", or move the condition into "description".',
      };
    }
    const root = ctx.root;
    const resolved = allOfBranches(node.schema, root);
    const merged = mergedAllOf(node.schema, resolved?.branches ?? null);
    const count = Array.isArray(node.schema.allOf) ? node.schema.allOf.length : 0;
    const subject = count === 1 ? 'the "allOf" branch' : `the ${count} "allOf" branches`;
    // What the result is, so the title reads right for the string or number an annotated
    // scalar field merges into as well as for an object.
    const target = merged && isObjectSchema(merged) ? "object" : "schema";
    const naming = resolved ? describeInlined(resolved.inlined) : "";
    return {
      message: '"allOf" is not supported.',
      hint: merged ? "Merge the subschemas into a single object." : "Merge the subschemas into a single object by hand.",
      ...(merged
        ? {
            fix: {
              title: `Merge ${subject} into the ${target}${naming}.`,
              rewrite: (schema: JsonSchema) => mergedAllOf(schema, allOfBranches(schema, root)?.branches ?? null) ?? schema,
              prunes: (resolved?.inlined ?? []).map((entry) => entry.path),
            },
          }
        : {}),
    };
  },
);

const noOneOf = noOneOfRule(
  meta("no-one-of", {
    severity: "error",
    summary: 'Unions must use "anyOf"; "oneOf" is not supported.',
    notes:
      'The documentation lists "anyOf" as the only supported union keyword. The fix renames "oneOf" to "anyOf", ' +
      "which widens the union from exactly one matching branch to at least one; make the branches mutually " +
      'exclusive if that matters. A schema that already has an "anyOf" of its own is left to be merged by hand.',
    fixable: true,
  }),
);

const unsupportedFormat = allowedFormats(
  meta("unsupported-format", {
    severity: "error",
    summary: 'String "format" must be one of the documented formats.',
    fixable: true,
    notes:
      'The fix removes "format" and states what it required in "description", so the requirement still reaches the ' +
      'model as words: "format": "uri" becomes "Must be an absolute URI, such as https://example.com/a." Nothing ' +
      "checks the format any more, so validate the field in your code.",
  }),
  SUPPORTED_FORMATS,
);

const undocumentedKeyword = forbiddenKeywords(
  meta("undocumented-keyword", {
    severity: "warn",
    summary: "Validation keywords absent from the documented per-type keyword lists.",
    notes:
      "The docs enumerate the supported keywords for strings, numbers, and arrays. These keywords are not on those lists. " +
      "patternProperties is named only among the keywords fine-tuned models additionally do not support, which " +
      "suggests other models take it, but no list of supported keywords includes it, so it stays a warning.",
  }),
  [
    "patternProperties",
    "propertyNames",
    "minProperties",
    "maxProperties",
    "uniqueItems",
    "contains",
    "minContains",
    "maxContains",
    "prefixItems",
    "unevaluatedProperties",
    "unevaluatedItems",
  ],
  (keyword) => ({
    message: `"${keyword}" is not documented as supported and may be rejected.`,
    hint: `Remove "${keyword}" and state the constraint in "description".`,
  }),
);

/**
 * The deepest chain of nested object schemas, following local `$ref`s.
 * `objects` counts the root, so nesting levels are `objects - 1`.
 */
function deepestObjectChain(root: JsonSchema): { objects: number; path: string } {
  type Measure = { objects: number; path: string };
  const memo = new Map<string, Measure>();
  const active = new Set<string>();

  const measure = (schema: JsonSchema, path: string): Measure => {
    const cached = memo.get(path);
    if (cached) return cached;
    if (active.has(path)) return { objects: 0, path };
    active.add(path);

    let best: Measure = { objects: 0, path };
    const consider = (candidate: Measure): void => {
      if (candidate.objects > best.objects) best = candidate;
    };

    for (const child of children(schema, path)) {
      // Definitions only add depth where they are referenced.
      if (child.parentKeyword === "$defs" || child.parentKeyword === "definitions") continue;
      consider(measure(child.schema, child.path));
    }
    if (typeof schema.$ref === "string") {
      const target = resolveLocalRef(root, schema.$ref);
      if (target) consider(measure(target.schema, target.path));
    }

    active.delete(path);
    const result = isObjectSchema(schema) ? { objects: best.objects + 1, path: best.path } : best;
    memo.set(path, result);
    return result;
  };

  return measure(root, "");
}

const nestingDepth: Rule = {
  ...meta("nesting-depth", {
    severity: "error",
    summary: `A schema may have up to ${MAX_NESTING_LEVELS} levels of nesting.`,
    notes:
      "Counts object schemas nested below the root object, following $refs. Recursive references are counted once.",
  }),
  check(ctx) {
    const deepest = deepestObjectChain(ctx.root);
    const levels = deepest.objects - 1;
    if (levels <= MAX_NESTING_LEVELS) return;
    ctx.report({
      path: deepest.path,
      message: `Objects are nested ${levels} levels deep; the limit is ${MAX_NESTING_LEVELS}.`,
      hint: "Flatten the structure, or split it across multiple calls.",
    });
  },
};

/**
 * The object properties of the root and of each definition, which the docs limit separately.
 * A count takes in the properties of the inline objects below its schema and leaves out those
 * of the definitions inside it; a definition is counted once, where it is defined, however
 * many `$ref`s use it.
 */
function propertyCounts(root: JsonSchema): Array<{ path: string; count: number }> {
  const definitions: Array<{ path: string; count: number }> = [];
  const count = (schema: JsonSchema, path: string): number => {
    let total = isJsonSchema(schema.properties) ? Object.keys(schema.properties).length : 0;
    for (const child of children(schema, path)) {
      const own = count(child.schema, child.path);
      if (child.parentKeyword === "$defs" || child.parentKeyword === "definitions") {
        definitions.push({ path: child.path, count: own });
      } else {
        total += own;
      }
    }
    return total;
  };
  const rootCount = count(root, "");
  return [{ path: "", count: rootCount }, ...definitions];
}

const maxProperties: Rule = {
  ...meta("max-properties", {
    severity: "error",
    summary: `The root schema and each definition may have up to ${MAX_PROPERTIES} object properties.`,
    notes:
      "Each count takes in the properties of the inline objects below the schema, and leaves out those of the " +
      "definitions inside it, which are counted on their own. A definition is counted once, where it is defined, " +
      "however many $refs use it.",
  }),
  check(ctx) {
    for (const { path, count } of propertyCounts(ctx.root)) {
      if (count <= MAX_PROPERTIES) continue;
      ctx.report({
        path,
        message: `${path === "" ? "The root schema" : "This definition"} declares ${count} object properties; the limit is ${MAX_PROPERTIES}.`,
        hint: "Remove properties, or move part of the schema into a definition, which has a limit of its own.",
      });
    }
  },
};

const enumLimits: Rule = {
  ...meta("enum-limits", {
    severity: "error",
    summary: `Up to ${MAX_TOTAL_ENUM_VALUES} enum values in total; the string values of an enum with more than ${LARGE_ENUM_THRESHOLD} values may total at most ${LARGE_ENUM_MAX_CHARS.toLocaleString("en-US")} code points.`,
    notes:
      `Every value counts toward the ${MAX_TOTAL_ENUM_VALUES} and the ${LARGE_ENUM_THRESHOLD}, null included; only ` +
      `string values count toward the ${LARGE_ENUM_MAX_CHARS.toLocaleString("en-US")} code points. The docs give the ` +
      `${MAX_TOTAL_ENUM_VALUES} values "per schema" and, unlike the property limit, do not split them between the ` +
      "root and its definitions, so every enum in the document counts.",
  }),
  check(ctx) {
    let total = 0;
    for (const node of ctx.nodes) {
      const values = node.schema.enum;
      if (!Array.isArray(values)) continue;
      total += values.length;

      const strings = values.filter((value): value is string => typeof value === "string");
      const chars = strings.reduce((sum, value) => sum + codePoints(value), 0);
      if (values.length > LARGE_ENUM_THRESHOLD && chars > LARGE_ENUM_MAX_CHARS) {
        ctx.report({
          path: node.path,
          message: `Enum has ${values.length} values whose strings total ${chars} code points; the strings of an enum with more than ${LARGE_ENUM_THRESHOLD} values may total at most ${LARGE_ENUM_MAX_CHARS}.`,
        });
      }
    }
    if (total > MAX_TOTAL_ENUM_VALUES) {
      ctx.report({
        path: "",
        message: `The schema declares ${total} enum values in total; the limit is ${MAX_TOTAL_ENUM_VALUES}.`,
      });
    }
  },
};

const stringBudget: Rule = {
  ...meta("string-budget", {
    severity: "error",
    summary: `Property names, definition names, and the string values of enum and const may total at most ${MAX_STRING_BUDGET.toLocaleString("en-US")} Unicode code points.`,
  }),
  check(ctx) {
    let chars = 0;
    for (const { schema } of ctx.nodes) {
      for (const keyword of ["properties", "$defs", "definitions"]) {
        const map = schema[keyword];
        if (isJsonSchema(map)) chars += Object.keys(map).reduce((sum, key) => sum + codePoints(key), 0);
      }
      if (Array.isArray(schema.enum)) {
        for (const value of schema.enum) if (typeof value === "string") chars += codePoints(value);
      }
      if (typeof schema.const === "string") chars += codePoints(schema.const);
    }
    if (chars <= MAX_STRING_BUDGET) return;
    ctx.report({
      path: "",
      message: `Names and enum/const values total ${chars} code points; the limit is ${MAX_STRING_BUDGET}.`,
    });
  },
};

export const openai: Provider = {
  id: "openai",
  name: "OpenAI",
  mode: "Structured Outputs (strict: true)",
  rules: [
    rootObject,
    allRequired,
    additionalPropertiesFalse(
      meta("additional-properties-false", {
        severity: "error",
        summary: 'Every object must set "additionalProperties": false.',
      }),
    ),
    unsupportedComposition,
    noOneOf,
    unsupportedFormat,
    undocumentedKeyword,
    nestingDepth,
    maxProperties,
    enumLimits,
    stringBudget,
  ],
};
