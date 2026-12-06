import type { JsonSchema, Report, Rule, RuleContext, RuleMeta, SchemaFix, SchemaNode } from "../types.js";
import { isObjectSchema } from "../walk.js";

/** `schema` with `note` added as the last sentence of its description. */
export function withNote(schema: JsonSchema, note: string): JsonSchema {
  const existing = typeof schema.description === "string" ? schema.description.trim() : "";
  return { ...schema, description: existing.length > 0 ? `${existing} ${note}` : note };
}

/**
 * The title of a fix that removes a keyword and states it in `description` with `withNote`.
 * `subject` is the keyword quoted, and its value after it where that says more: `"format": "uri"`.
 */
export function foldTitle(subject: string): string {
  return `Remove ${subject} and state it in "description".`;
}

/** The keyword a fix titled by `foldTitle` folded into `description`, or undefined for any other title. */
export function foldedKeyword(title: string): string | undefined {
  return /^Remove "([^"]+)"(?:: .*)? and state it in "description"\.$/.exec(title)?.[1];
}

/** Calls `visit` for every node that uses one of `keywords`, once per keyword used. */
export function forEachKeyword(
  ctx: RuleContext,
  keywords: readonly string[],
  visit: (node: SchemaNode, keyword: string) => void,
): void {
  for (const node of ctx.nodes) {
    for (const keyword of keywords) {
      if (keyword in node.schema) visit(node, keyword);
    }
  }
}

/** Rule: every object schema must set `additionalProperties: false`. */
export function additionalPropertiesFalse(meta: RuleMeta): Rule {
  return {
    ...meta,
    fixable: true,
    check(ctx) {
      for (const node of ctx.nodes) {
        if (!isObjectSchema(node.schema) || node.schema.additionalProperties === false) continue;
        const current = node.schema.additionalProperties;
        ctx.report({
          path: node.path,
          message:
            current === undefined
              ? 'Object does not set "additionalProperties": false.'
              : '"additionalProperties" must be exactly false.',
          hint: 'Add "additionalProperties": false to this object.',
          fix: {
            title: 'Set "additionalProperties": false.',
            rewrite: (schema) => ({ ...schema, additionalProperties: false }),
          },
        });
      }
    },
  };
}

/**
 * What a dropped `format` becomes in `description`, one entry per format the JSON Schema
 * format vocabulary defines. Anything else — `binary`, `int64`, whatever a generator
 * invented — falls back to naming the format itself, which is all the schema said.
 */
const FORMAT_NOTES: Record<string, string> = {
  "date-time": "Must be a date and time, such as 2026-09-21T14:30:00Z.",
  date: "Must be a date, such as 2026-09-21.",
  time: "Must be a time of day, such as 14:30:00Z.",
  duration: "Must be a duration, such as P3DT12H.",
  email: "Must be an email address.",
  "idn-email": "Must be an email address, which may use non-ASCII characters.",
  hostname: "Must be a hostname.",
  "idn-hostname": "Must be a hostname, which may use non-ASCII characters.",
  ipv4: "Must be an IPv4 address.",
  ipv6: "Must be an IPv6 address.",
  uri: "Must be an absolute URI, such as https://example.com/a.",
  "uri-reference": "Must be a URI, absolute or relative.",
  iri: "Must be an absolute URI, which may use non-ASCII characters.",
  "iri-reference": "Must be a URI, absolute or relative, which may use non-ASCII characters.",
  "uri-template": "Must be a URI template, such as https://example.com/{id}.",
  uuid: "Must be a UUID.",
  regex: "Must be a regular expression.",
  "json-pointer": "Must be a JSON Pointer, such as /items/0/name.",
  "relative-json-pointer": "Must be a relative JSON Pointer, such as 1/name.",
};

/** Removes `format` and says what it required in `description`, so the requirement survives. */
function dropFormat(format: string): SchemaFix {
  const note = FORMAT_NOTES[format] ?? `Must be a string in the "${format}" format.`;
  return {
    title: foldTitle(`"format": "${format}"`),
    rewrite(current) {
      // The node may have been rewritten since the finding was reported.
      if (current.format !== format) return current;
      const { format: _dropped, ...rest } = current;
      return withNote(rest, note);
    },
  };
}

/**
 * Rule: string `format` must be one of `allowed`. A rule that declares itself `fixable`
 * attaches the rewrite the provider SDKs apply: drop the format, state it in `description`.
 * A rule for a provider that merely leaves the format undocumented should not, because
 * dropping a format that may well work would give up a constraint for nothing.
 */
export function allowedFormats(meta: RuleMeta, allowed: readonly string[]): Rule {
  return {
    ...meta,
    check(ctx) {
      for (const node of ctx.nodes) {
        const { format } = node.schema;
        if (typeof format !== "string" || allowed.includes(format)) continue;
        ctx.report({
          path: node.path,
          message: `String format "${format}" is not one of the documented formats.`,
          hint: `Documented formats: ${allowed.join(", ")}. Otherwise drop "format" and describe the shape in "description".`,
          ...(meta.fixable ? { fix: dropFormat(format) } : {}),
        });
      }
    },
  };
}

/**
 * Rule: none of `keywords` may appear. `describe` receives the node and the context as well,
 * so a rule can attach a `fix` only to the occurrences it knows how to rewrite, and can reach
 * the root when rewriting one means resolving a `$ref`.
 */
export function forbiddenKeywords(
  meta: RuleMeta,
  keywords: readonly string[],
  describe: (keyword: string, node: SchemaNode, ctx: RuleContext) => Omit<Report, "path">,
): Rule {
  return {
    ...meta,
    check(ctx) {
      forEachKeyword(ctx, keywords, (node, keyword) => {
        ctx.report({ path: node.path, ...describe(keyword, node, ctx) });
      });
    },
  };
}

/**
 * The same schema with its `oneOf` renamed to `anyOf`, keeping the branches and the
 * position of the keyword. Returns null when there is nothing safe to rename: a `oneOf`
 * that is not a list of branches, or a schema that already has an `anyOf`, which would
 * be overwritten.
 */
function oneOfAsAnyOf(schema: JsonSchema): JsonSchema | null {
  if (!Array.isArray(schema.oneOf) || "anyOf" in schema) return null;
  const rewritten: JsonSchema = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === "oneOf") rewritten.anyOf = value;
    else rewritten[keyword] = value;
  }
  return rewritten;
}

function quotedList(keywords: readonly string[]): string {
  const quoted = keywords.map((keyword) => `"${keyword}"`);
  return quoted.length <= 1 ? quoted.join("") : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

/**
 * Rule: no `oneOf`, with a fix that renames it to `anyOf`, the union keyword the provider
 * documents instead. `notBesideAnyOf` lists keywords the provider rejects beside an
 * `anyOf`: where one of them sits beside the `oneOf`, the rename would only trade one
 * unsupported construct for another, so the finding says how to restructure it instead.
 */
export function noOneOf(meta: RuleMeta, notBesideAnyOf: readonly string[] = []): Rule {
  return forbiddenKeywords(meta, ["oneOf"], (_keyword, node) => {
    const beside = notBesideAnyOf.filter((keyword) => keyword in node.schema);
    if (beside.length > 0) {
      return {
        message: '"oneOf" is not supported.',
        hint:
          `Replace "oneOf" with "anyOf" and move ${quotedList(beside)} into each of its branches, ` +
          `since "anyOf" cannot sit beside ${beside.length === 1 ? "it" : "them"}.`,
      };
    }
    return {
      message: '"oneOf" is not supported.',
      hint: 'Replace "oneOf" with "anyOf".',
      ...(oneOfAsAnyOf(node.schema)
        ? {
            fix: {
              title: 'Rename "oneOf" to "anyOf".',
              rewrite: (schema: JsonSchema) => oneOfAsAnyOf(schema) ?? schema,
              // A comment on the "oneOf", or on one of its branches, goes with it to the "anyOf".
              renames: [["/oneOf", "/anyOf"]],
            },
          }
        : {}),
    };
  });
}

function count(value: number, noun: string, plural = `${noun}s`): string {
  return `${value} ${value === 1 ? noun : plural}`;
}

/**
 * What a dropped constraint becomes in `description`: a sentence the model reads as an
 * instruction, "Must be at least 100.", where the Anthropic SDKs append `{minimum: 100}`.
 * The empty string means the keyword carries no constraint worth describing; null means
 * the value is not one this can phrase, so the finding is reported without a fix rather
 * than with a sentence that does not say what the schema meant.
 */
function constraintNote(keyword: string, value: unknown): string | null {
  // "uniqueItems": false allows what every array already allows.
  if (keyword === "uniqueItems") return value === true ? "Items must be unique." : value === false ? "" : null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;

  switch (keyword) {
    case "minimum":
      return `Must be at least ${value}.`;
    case "maximum":
      return `Must be at most ${value}.`;
    case "exclusiveMinimum":
      return `Must be greater than ${value}.`;
    case "exclusiveMaximum":
      return `Must be less than ${value}.`;
    case "multipleOf":
      return `Must be a multiple of ${value}.`;
    case "minLength":
      return `Must be at least ${count(value, "character")} long.`;
    case "maxLength":
      return `Must be at most ${count(value, "character")} long.`;
    case "minItems":
      return `Must have at least ${count(value, "item")}.`;
    case "maxItems":
      return `Must have at most ${count(value, "item")}.`;
    case "minProperties":
      return `Must have at least ${count(value, "property", "properties")}.`;
    case "maxProperties":
      return `Must have at most ${count(value, "property", "properties")}.`;
    default:
      return null;
  }
}

/**
 * The rewrite for a constraint a provider does not enforce: remove the keyword and state
 * what it required in `description`, which is what the Anthropic SDKs do when they transform
 * a schema. `keep` is a value the docs do support to set the keyword to instead of removing
 * it, which only Anthropic's `minItems` has. Returns null when the constraint cannot be
 * phrased, and the finding then carries no fix.
 */
export function moveToDescription(keyword: string, schema: JsonSchema, keep?: number): SchemaFix | null {
  const note = constraintNote(keyword, schema[keyword]);
  if (note === null) return null;

  const title =
    note === ""
      ? `Remove "${keyword}".`
      : keep === undefined
        ? foldTitle(`"${keyword}"`)
        : `Lower "${keyword}" to ${keep} and state the real minimum in "description".`;

  return {
    title,
    rewrite(current) {
      // The node may have been rewritten since the finding was reported.
      if (constraintNote(keyword, current[keyword]) !== note) return current;
      const rewritten: JsonSchema = {};
      for (const [key, value] of Object.entries(current)) {
        if (key !== keyword) rewritten[key] = value;
        else if (keep !== undefined) rewritten[key] = keep;
      }
      return note === "" ? rewritten : withNote(rewritten, note);
    },
  };
}

/** Spreads into a report, so `fix` is absent rather than undefined when there is none. */
export function optionalFix(fix: SchemaFix | null): { fix?: SchemaFix } {
  return fix === null ? {} : { fix };
}
