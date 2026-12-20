import { describe, expect, it } from "vitest";
import { findingsFor, ruleIds } from "./helpers.js";

describe("gemini", () => {
  it("accepts the documented subset, including optional properties, anyOf, and recursion", () => {
    const schema = {
      type: "object",
      title: "Employee",
      description: "An employee and their reports.",
      properties: {
        name: { type: "string" },
        level: { type: "integer", minimum: 1, maximum: 10 },
        joined: { type: "string", format: "date" },
        status: { anyOf: [{ type: "string", enum: ["active", "left"] }, { type: "null" }] },
        position: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }], minItems: 2, maxItems: 2 },
        reports: { type: "array", items: { $ref: "#" } },
      },
      required: ["name"],
      additionalProperties: { type: "string" },
    };
    expect(findingsFor("gemini", schema)).toEqual([]);
  });

  it("undocumented-keyword warns, because unsupported keywords may be silently ignored", () => {
    const found = findingsFor("gemini", {
      type: "object",
      properties: { code: { type: "string", pattern: "^[A-Z]{3}$", multipleOf: 3 } },
    });
    expect(found.map((finding) => [finding.ruleId, finding.severity])).toEqual([
      ["gemini/undocumented-keyword", "warn"],
      ["gemini/undocumented-keyword", "warn"],
    ]);
  });

  it("unenforced-constraint warns about each constraint the docs say the API strips", () => {
    const found = findingsFor("gemini", {
      type: "object",
      properties: {
        code: { type: "string", minLength: 3, maxLength: 3 },
        labels: { type: "object", minProperties: 1, maxProperties: 5 },
        tags: { type: "array", items: { type: "string" }, uniqueItems: true },
        ids: { type: "array", contains: { type: "integer" }, minContains: 1, maxContains: 2 },
      },
    });
    expect(found.map((finding) => [finding.ruleId, finding.severity, finding.path, finding.message])).toEqual(
      [
        ["/properties/code", "minLength"],
        ["/properties/code", "maxLength"],
        ["/properties/labels", "minProperties"],
        ["/properties/labels", "maxProperties"],
        ["/properties/tags", "uniqueItems"],
        ["/properties/ids", "contains"],
        ["/properties/ids", "minContains"],
        ["/properties/ids", "maxContains"],
      ].map(([path, keyword]) => [
        "gemini/unenforced-constraint",
        "warn",
        path,
        `"${keyword}" is not enforced; the API strips it from the schema without an error.`,
      ]),
    );
  });

  it("unenforced-constraint leaves the array bounds the docs say are enforced alone", () => {
    expect(ruleIds("gemini", { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 })).toEqual([]);
  });

  it("unenforced-constraint moves the constraint into the description", () => {
    const [length] = findingsFor("gemini", { type: "string", description: "A country code.", maxLength: 2 });
    expect(length?.fix?.title).toBe('Remove "maxLength" and state it in "description".');
    expect(length?.fix?.rewrite({ type: "string", description: "A country code.", maxLength: 2 })).toEqual({
      type: "string",
      description: "A country code. Must be at most 2 characters long.",
    });

    const [count] = findingsFor("gemini", { type: "object", minProperties: 1 });
    expect(count?.fix?.rewrite({ type: "object", minProperties: 1 })).toEqual({
      type: "object",
      description: "Must have at least 1 property.",
    });
    const [most] = findingsFor("gemini", { type: "object", maxProperties: 4 });
    expect(most?.fix?.rewrite({ type: "object", maxProperties: 4 })).toEqual({
      type: "object",
      description: "Must have at most 4 properties.",
    });
  });

  it("unenforced-constraint has no sentence for contains, so it attaches no fix", () => {
    const found = findingsFor("gemini", { type: "array", contains: { type: "integer" }, minContains: 2 });
    expect(found.map((finding) => finding.fix)).toEqual([undefined, undefined]);
  });

  it("unenforced-composition warns that allOf is ignored", () => {
    const found = findingsFor("gemini", {
      type: "object",
      properties: { address: { allOf: [{ $ref: "#/$defs/address" }], description: "Where to send it." } },
      $defs: { address: { type: "object", properties: { city: { type: "string" } } } },
    });
    expect(found.map((finding) => [finding.ruleId, finding.severity, finding.path, finding.message])).toEqual([
      [
        "gemini/unenforced-composition",
        "warn",
        "/properties/address",
        '"allOf" is ignored, so the API does not enforce it.',
      ],
    ]);
    expect(found[0]?.fix).toBeUndefined();
  });

  it("unenforced-composition warns that oneOf is treated as anyOf, and keeps it", () => {
    const found = findingsFor("gemini", {
      type: "object",
      properties: { v: { oneOf: [{ type: "string" }, { type: "integer" }] } },
    });
    expect(found.map((finding) => [finding.ruleId, finding.severity, finding.path, finding.message])).toEqual([
      [
        "gemini/unenforced-composition",
        "warn",
        "/properties/v",
        '"oneOf" is treated as "anyOf"; the API does not enforce that only one branch matches.',
      ],
    ]);
    expect(found[0]?.fix).toBeUndefined();
  });

  it("unenforced-composition warns that a union beside a sibling type is ignored, once per keyword", () => {
    const found = findingsFor("gemini", {
      type: "object",
      properties: {
        contact: {
          type: "object",
          properties: { email: { type: "string" }, phone: { type: "string" } },
          anyOf: [{ required: ["email"] }, { required: ["phone"] }],
        },
        id: { type: "string", oneOf: [{ enum: ["a"] }, { enum: ["b"] }] },
      },
    });
    expect(found.every((finding) => finding.ruleId === "gemini/unenforced-composition")).toBe(true);
    expect(found.map((finding) => [finding.path, finding.message])).toEqual([
      ["/properties/contact", '"anyOf" beside "type" is ignored, so the API does not enforce it.'],
      ["/properties/id", '"oneOf" beside "type" is ignored, so the API does not enforce it.'],
    ]);
  });

  it("unenforced-composition leaves a standalone anyOf, and one beside properties without a type, alone", () => {
    expect(
      ruleIds("gemini", {
        anyOf: [
          { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
          { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        ],
      }),
    ).toEqual([]);
    expect(
      ruleIds("gemini", {
        properties: { email: { type: "string" }, phone: { type: "string" } },
        anyOf: [{ required: ["email"] }, { required: ["phone"] }],
      }),
    ).toEqual([]);
  });

  it("undocumented-keyword no longer reports the combining keywords the docs now describe", () => {
    const found = findingsFor("gemini", { allOf: [{ type: "string" }], oneOf: [{ type: "string" }] });
    expect(found.map((finding) => finding.ruleId)).toEqual([
      "gemini/unenforced-composition",
      "gemini/unenforced-composition",
    ]);
  });

  it("undocumented-format warns about formats beyond date-time, date, and time", () => {
    expect(ruleIds("gemini", { type: "string", format: "email" })).toEqual(["gemini/undocumented-format"]);
    expect(ruleIds("gemini", { type: "string", format: "date-time" })).toEqual([]);
  });

  it("undocumented-format keeps the format, because it is undocumented rather than rejected", () => {
    const [finding] = findingsFor("gemini", { type: "string", format: "email" });
    expect(finding?.fix).toBeUndefined();
  });

  it("never reports errors", () => {
    const found = findingsFor("gemini", {
      not: {},
      if: {},
      allOf: [],
      const: 1,
      format: "uri",
      multipleOf: 2,
      maxLength: 3,
    });
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((finding) => finding.severity === "warn")).toBe(true);
  });
});
