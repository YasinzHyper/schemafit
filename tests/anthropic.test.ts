import { describe, expect, it } from "vitest";
import type { JsonSchema } from "../src/index.js";
import { unsupportedRegexFeatures } from "../src/providers/anthropic.js";
import { findingsFor, ruleIds, strictObject } from "./helpers.js";

const ids = (schema: JsonSchema): string[] => ruleIds("anthropic", schema);

describe("anthropic", () => {
  it("accepts a schema that follows every rule", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        name: { type: "string", pattern: "^[A-Z][a-z]+( [A-Z][a-z]+)*$" },
        website: { type: "string", format: "uri" },
        plan: { enum: ["free", "pro", null] },
        tags: { type: "array", items: { type: "string" }, minItems: 1 },
        address: { allOf: [{ type: "object", properties: {}, additionalProperties: false }] },
        billing: { $ref: "#/$defs/address" },
      },
      required: ["name"],
      additionalProperties: false,
      $defs: { address: strictObject({ city: { type: "string", default: "Berlin" } }) },
    };
    expect(findingsFor("anthropic", schema)).toEqual([]);
  });

  it("additional-properties-false applies to every object", () => {
    const schema = strictObject({ inner: { type: "object", properties: {} } });
    expect(findingsFor("anthropic", schema).map((finding) => [finding.ruleId, finding.path])).toEqual([
      ["anthropic/additional-properties-false", "/properties/inner"],
    ]);
  });

  it("no-recursive-schemas points at the $ref that closes the cycle", () => {
    const schema = strictObject({ children: { type: "array", items: { $ref: "#" } } });
    expect(findingsFor("anthropic", schema).map((finding) => [finding.ruleId, finding.path])).toEqual([
      ["anthropic/no-recursive-schemas", "/properties/children/items"],
    ]);
  });

  it("no-external-ref rejects refs to other documents", () => {
    expect(ids(strictObject({ a: { $ref: "https://example.com/address.json" } }))).toEqual(["anthropic/no-external-ref"]);
    expect(ids(strictObject({ a: { $ref: "common.json#/$defs/address" } }))).toEqual(["anthropic/no-external-ref"]);
  });

  it("enum-primitives rejects objects and arrays inside enum", () => {
    expect(ids(strictObject({ a: { enum: [{ x: 1 }] } }))).toEqual(["anthropic/enum-primitives"]);
    expect(ids(strictObject({ a: { enum: [["x"]] } }))).toEqual(["anthropic/enum-primitives"]);
    expect(ids(strictObject({ a: { enum: ["x", 1, true, null] } }))).toEqual([]);
  });

  it("no-numeric-constraints reports each keyword", () => {
    const found = findingsFor("anthropic", strictObject({ n: { type: "number", minimum: 0, exclusiveMaximum: 1, multipleOf: 0.1 } }));
    expect(found.map((finding) => finding.ruleId)).toEqual(Array(3).fill("anthropic/no-numeric-constraints"));
  });

  it("no-string-length rejects minLength and maxLength", () => {
    expect(ids(strictObject({ s: { type: "string", minLength: 1, maxLength: 5 } }))).toEqual(["anthropic/no-string-length"]);
  });

  it("array-constraints allows only minItems 0 and 1", () => {
    expect(ids(strictObject({ a: { type: "array", items: {}, minItems: 0 } }))).toEqual([]);
    expect(ids(strictObject({ a: { type: "array", items: {}, minItems: 1 } }))).toEqual([]);
    expect(ids(strictObject({ a: { type: "array", items: {}, minItems: 2 } }))).toEqual(["anthropic/array-constraints"]);
    expect(ids(strictObject({ a: { type: "array", items: {}, maxItems: 3 } }))).toEqual(["anthropic/array-constraints"]);
    expect(ids(strictObject({ a: { type: "array", items: {}, uniqueItems: true } }))).toEqual(["anthropic/array-constraints"]);
  });

  it("attaches a fix that restates the constraint in the description", () => {
    const [finding] = findingsFor("anthropic", strictObject({ n: { type: "integer", maximum: 9 } }));
    expect(finding?.fix?.title).toBe('Remove "maximum" and state it in "description".');
    expect(finding?.fix?.rewrite({ type: "integer", maximum: 9 })).toEqual({
      type: "integer",
      description: "Must be at most 9.",
    });
  });

  it("unsupported-format accepts uri, unlike OpenAI", () => {
    expect(ids(strictObject({ a: { type: "string", format: "uri" } }))).toEqual([]);
    expect(ids(strictObject({ a: { type: "string", format: "regex" } }))).toEqual(["anthropic/unsupported-format"]);
  });

  it("unsupported-format names a format it has no wording for instead of inventing one", () => {
    const [finding] = findingsFor("anthropic", strictObject({ a: { type: "string", format: "int64" } }));
    expect(finding?.fix?.title).toBe('Remove "format": "int64" and state it in "description".');
    expect(finding?.fix?.rewrite({ type: "string", format: "int64", description: "An id." })).toEqual({
      type: "string",
      description: 'An id. Must be a string in the "int64" format.',
    });
  });

  describe("allOf branches", () => {
    const base = strictObject({ name: { type: "string" } });
    const paths = (schema: JsonSchema) =>
      findingsFor("anthropic", schema).map((finding) => [finding.ruleId, finding.path]);

    it("allof-ref rejects a $ref in an allOf of two or more schemas", () => {
      const schema = strictObject(
        { a: { allOf: [{ $ref: "#/$defs/base" }, { required: ["name"] }] } },
        { $defs: { base } },
      );
      expect(paths(schema)).toEqual([["anthropic/allof-ref", "/properties/a/allOf/0"]]);
      expect(findingsFor("anthropic", schema)[0]?.message).toBe('"$ref" in an "allOf" of 2 schemas is not supported.');
    });

    it("allof-ref accepts the $ref of an allOf of one schema, as Pydantic wraps an annotated model field", () => {
      const schema = strictObject(
        { a: { allOf: [{ $ref: "#/$defs/base" }], description: "The base." } },
        { $defs: { base } },
      );
      expect(findingsFor("anthropic", schema)).toEqual([]);
    });

    it("allof-nested-composition rejects an anyOf or allOf directly in an allOf of two or more schemas", () => {
      const schema = strictObject({
        a: {
          allOf: [
            { anyOf: [{ type: "string" }, { type: "null" }] },
            { allOf: [{ type: "string" }, { pattern: "^[a-z]+$" }] },
            { description: "Lowercase, if given." },
          ],
        },
      });
      expect(paths(schema)).toEqual([
        ["anthropic/allof-nested-composition", "/properties/a/allOf/0"],
        ["anthropic/allof-nested-composition", "/properties/a/allOf/1"],
      ]);
      expect(findingsFor("anthropic", schema).map((finding) => finding.message)).toEqual([
        '"anyOf" in an "allOf" of 3 schemas is not supported.',
        '"allOf" in an "allOf" of 3 schemas is not supported.',
      ]);
    });

    it("allof-nested-composition accepts an anyOf in the one schema of an allOf, or deeper inside a branch", () => {
      const schema = strictObject({
        a: { allOf: [{ anyOf: [{ type: "string" }, { type: "null" }] }] },
        b: {
          allOf: [
            strictObject({ c: { anyOf: [{ type: "string" }, { type: "null" }] } }),
            { required: ["c"] },
          ],
        },
      });
      expect(findingsFor("anthropic", schema)).toEqual([]);
    });
  });

  describe("regex-features", () => {
    it.each([
      ["(a)\\1", ["backreference"]],
      ["(?<word>a)\\k<word>", ["backreference"]],
      ["^(?=.*\\d).+$", ["lookahead assertion"]],
      ["(?<!un)happy", ["lookbehind assertion"]],
      ["\\bword\\b", ["word boundary (\\b)"]],
    ])("detects unsupported features in %s", (pattern, expected) => {
      expect(unsupportedRegexFeatures(pattern)).toEqual(expected);
    });

    it.each(["^\\d{3}-\\d{4}$", "[\\b\\1]+", "\\\\b", "(?:a|b)+", "(?<name>a)", "^[^()]*$"])(
      "accepts %s",
      (pattern) => {
        expect(unsupportedRegexFeatures(pattern)).toEqual([]);
      },
    );

    it("reports the pattern's location", () => {
      const [finding] = findingsFor("anthropic", strictObject({ a: { type: "string", pattern: "\\bfoo" } }));
      expect(finding?.ruleId).toBe("anthropic/regex-features");
      expect(finding?.path).toBe("/properties/a");
    });
  });

  it("no-one-of asks for anyOf and attaches the rename", () => {
    const contact: JsonSchema = {
      description: "Where to reach the customer.",
      oneOf: [{ type: "string", format: "email" }, { type: "string", pattern: "^\\+[0-9]+$" }],
    };
    const [finding, ...rest] = findingsFor("anthropic", strictObject({ contact }));
    expect(rest).toEqual([]);
    expect([finding?.ruleId, finding?.severity, finding?.path]).toEqual(["anthropic/no-one-of", "error", "/properties/contact"]);
    expect(finding?.fix?.title).toBe('Rename "oneOf" to "anyOf".');
    expect(finding?.fix?.rewrite(contact)).toEqual({ description: contact.description, anyOf: contact.oneOf });

    expect(ids(strictObject({ contact: { description: contact.description, anyOf: contact.oneOf } }))).toEqual([]);
  });

  it("no-one-of does not rename a oneOf beside type or properties into an anyOf the API rejects too", () => {
    const status = { type: "string", oneOf: [{ const: "open" }, { const: "closed" }] };
    const [beside] = findingsFor("anthropic", strictObject({ status }));
    expect(beside?.ruleId).toBe("anthropic/no-one-of");
    expect(beside?.fix).toBeUndefined();
    expect(beside?.hint).toBe(
      'Replace "oneOf" with "anyOf" and move "type" into each of its branches, since "anyOf" cannot sit beside it.',
    );

    const object = strictObject({ email: { type: "string" } }, { oneOf: [{ description: "a" }, { description: "b" }] });
    const [root] = findingsFor("anthropic", object);
    expect([root?.ruleId, root?.path, root?.fix]).toEqual(["anthropic/no-one-of", "", undefined]);
    expect(root?.hint).toContain('move "type" and "properties" into each of its branches, since "anyOf" cannot sit beside them.');
  });

  it("no-not rejects the keyword, and leaves a property named not alone", () => {
    const schema = strictObject({ name: { type: "string", not: { const: "" } } });
    expect(findingsFor("anthropic", schema).map((finding) => [finding.ruleId, finding.severity, finding.path, finding.fix])).toEqual([
      ["anthropic/no-not", "error", "/properties/name", undefined],
    ]);

    expect(ids(strictObject({ not: { type: "boolean" } }))).toEqual([]);
  });

  it("optional-parameters-limit allows 24 optional parameters and rejects 25", () => {
    const optional = (count: number): JsonSchema => ({
      type: "object",
      properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { type: "string" }])),
      required: [],
      additionalProperties: false,
    });
    expect(ids(optional(24))).toEqual([]);
    expect(ids(optional(25))).toEqual(["anthropic/optional-parameters-limit"]);
  });

  it("union-parameters-limit counts anyOf and type-array parameters", () => {
    const unions = (count: number): JsonSchema =>
      strictObject(
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `p${i}`,
            i % 2 === 0 ? { type: ["string", "null"] } : { anyOf: [{ type: "string" }, { type: "null" }] },
          ]),
        ),
      );
    expect(ids(unions(16))).toEqual([]);
    expect(ids(unions(17))).toEqual(["anthropic/union-parameters-limit"]);
  });

  it("enum-casing warns about values that differ only in capitalization", () => {
    const [finding] = findingsFor("anthropic", strictObject({ a: { enum: ["Topic one", "Topic One", "other"] } }));
    expect(finding?.ruleId).toBe("anthropic/enum-casing");
    expect(finding?.severity).toBe("warn");
    expect(ids(strictObject({ a: { enum: ["same", "same", "Other"] } }))).toEqual([]);
  });

  it("enum-casing compares the const and enum branches of one anyOf", () => {
    const literals = { anyOf: [{ type: "string", const: "Open" }, { type: "string", const: "open" }] };
    const [finding] = findingsFor("anthropic", strictObject({ status: literals }));
    expect(finding?.ruleId).toBe("anthropic/enum-casing");
    expect(finding?.path).toBe("/properties/status");
    expect(finding?.message).toBe('"anyOf" values differ only in capitalization: "Open", "open".');

    const mixed = { anyOf: [{ enum: ["Closed", "Open"] }, { const: "OPEN" }, { type: "null" }] };
    expect(ids(strictObject({ status: mixed }))).toEqual(["anthropic/enum-casing"]);

    const distinct = { anyOf: [{ const: "open" }, { const: "closed" }, { const: "open" }] };
    expect(ids(strictObject({ status: distinct }))).toEqual([]);
  });

  it("enum-casing reports a branch's own enum once, at the branch", () => {
    const schema = strictObject({ status: { anyOf: [{ enum: ["Open", "open"] }, { type: "null" }] } });
    expect(findingsFor("anthropic", schema).map((finding) => [finding.ruleId, finding.path])).toEqual([
      ["anthropic/enum-casing", "/properties/status/anyOf/0"],
    ]);
  });
});
