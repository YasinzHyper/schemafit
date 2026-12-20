import type { Provider, Rule, RuleMeta } from "../types.js";
import { allowedFormats, forbiddenKeywords, moveToDescription, optionalFix } from "./shared.js";

const DOCS = "https://ai.google.dev/gemini-api/docs/structured-output";
const SOURCE = `${DOCS}#json-schema-support`;
const LIMITATIONS = `${DOCS}#limitations`;
const COMBINING = `${DOCS}#combining-schemas`;
const VERIFIED = "2026-12-20";

/**
 * The constraints the docs list under "Unenforced constraints": the API strips them from the
 * schema during request normalization instead of rejecting it.
 */
const UNENFORCED_KEYWORDS = [
  "minLength",
  "maxLength",
  "minProperties",
  "maxProperties",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
];

/**
 * Validation keywords outside the documented subset, which is: type, title, description,
 * properties, required, additionalProperties, enum, format, minimum, maximum, items,
 * prefixItems, minItems, maxItems, and the combining keywords anyOf, oneOf, and allOf, whose
 * limits gemini/unenforced-composition reports. The docs also use $ref and $defs.
 */
const UNDOCUMENTED_KEYWORDS = [
  "pattern",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "const",
  "not",
  "if",
  "then",
  "else",
  "patternProperties",
  "propertyNames",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
];

/** The union keywords the docs say the API ignores on any node that also sets a sibling `type`. */
const UNION_KEYWORDS = ["anyOf", "oneOf"];

function meta(
  name: string,
  rest: Omit<RuleMeta, "id" | "provider" | "source" | "verified"> & { source?: string },
): RuleMeta {
  return { id: `gemini/${name}`, provider: "gemini", source: SOURCE, verified: VERIFIED, ...rest };
}

const unenforcedComposition: Rule = {
  ...meta("unenforced-composition", {
    severity: "warn",
    source: COMBINING,
    summary: 'Combining keywords the API ignores ("allOf", "anyOf" or "oneOf" beside "type") or weakens ("oneOf").',
    notes:
      'The docs say the API "ignores `allOf` during schema compilation and does not enforce it during generation" ' +
      'and "ignores `anyOf` and `oneOf` on any node that also sets a sibling `type`", and of "oneOf" that it ' +
      '"behaves like `anyOf`. The API does not enforce mutual exclusivity between branches." The schema is ' +
      "accepted each time, so this is a warning: the constraint silently does nothing. Only a sibling " +
      '"type" is reported, because that is the sibling the docs name; a union beside "properties" alone is ' +
      'not. A "oneOf" beside a "type" is reported once, as ignored, since exclusivity is moot for a union the ' +
      'API does not enforce at all. A "oneOf" is reported whether or not its branches can overlap, which ' +
      "would take comparing them. No fix is attached. The API already treats a \"oneOf\" as an \"anyOf\", so " +
      "renaming it would drop the exclusivity from the schema without changing what the API does, and " +
      'merging an "allOf" or moving a "type" into each branch is left to be done by hand for now.',
  }),
  check(ctx) {
    for (const node of ctx.nodes) {
      const { schema, path } = node;
      if ("allOf" in schema) {
        ctx.report({
          path,
          message: '"allOf" is ignored, so the API does not enforce it.',
          hint: 'Merge the "allOf" schemas into this schema, or validate the value in your code.',
        });
      }
      for (const keyword of UNION_KEYWORDS) {
        if (!(keyword in schema)) continue;
        if ("type" in schema) {
          ctx.report({
            path,
            message: `"${keyword}" beside "type" is ignored, so the API does not enforce it.`,
            hint:
              `Move "type", and the keywords that describe it, into each branch so the "${keyword}" stands alone, ` +
              "or validate the value in your code.",
          });
        } else if (keyword === "oneOf") {
          ctx.report({
            path,
            message: '"oneOf" is treated as "anyOf"; the API does not enforce that only one branch matches.',
            hint:
              'Make the branches exclusive by construction, such as a property with a different "enum" value in ' +
              "each, or check in your code that only one matches.",
          });
        }
      }
    }
  },
};

export const gemini: Provider = {
  id: "gemini",
  name: "Gemini",
  mode: "Structured output (JSON Schema)",
  rules: [
    forbiddenKeywords(
      meta("undocumented-keyword", {
        severity: "warn",
        summary: "Validation keywords outside the documented JSON Schema subset.",
        notes:
          "Gemini documents a supported subset, the constraints it strips (gemini/unenforced-constraint), and the " +
          "combining keywords it does not enforce (gemini/unenforced-composition), but says nothing about these " +
          "keywords, so everything here is a warning: the keyword may be ignored (the constraint silently does " +
          "nothing) or the schema may be rejected.",
      }),
      UNDOCUMENTED_KEYWORDS,
      (keyword) => ({
        message: `"${keyword}" is outside the documented subset; it may be ignored or rejected.`,
        hint: `State the constraint in "description" and validate the value in your code.`,
      }),
    ),
    forbiddenKeywords(
      meta("unenforced-constraint", {
        severity: "warn",
        source: LIMITATIONS,
        summary: "Constraints the API strips instead of enforcing (minLength, maxLength, uniqueItems, ...).",
        fixable: true,
        notes:
          'The docs list these as unsupported and say the API "automatically strips and ignores them during request ' +
          'normalization rather than returning an error", so the schema is accepted and the constraint silently does ' +
          "nothing. That makes this a warning: nothing is rejected. The fix removes the keyword and states the constraint " +
          'in "description", which the docs recommend for rules the output grammar does not carry, so the model still ' +
          'sees it; validate the response in your code as well. "contains", "minContains", and "maxContains" are ' +
          "reported without a fix, because what they require cannot be put in a sentence of the description reliably.",
      }),
      UNENFORCED_KEYWORDS,
      (keyword, node) => ({
        message: `"${keyword}" is not enforced; the API strips it from the schema without an error.`,
        hint: `Remove "${keyword}", state the constraint in "description", and validate the value in your code.`,
        ...optionalFix(moveToDescription(keyword, node.schema)),
      }),
    ),
    unenforcedComposition,
    allowedFormats(
      meta("undocumented-format", {
        severity: "warn",
        summary: 'String "format" values other than date-time, date, and time are undocumented.',
        notes:
          'The docs introduce the list with "such as", so it may not be exhaustive. For the same reason there is no ' +
          "fix: dropping a format that is only undocumented, and may well work, would give up a constraint for nothing.",
      }),
      ["date-time", "date", "time"],
    ),
  ],
};
