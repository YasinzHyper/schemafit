import { fixExcept } from "./fix.js";
import { summarize } from "./lint.js";
import { joinPointer, resolvePointer, setPointer, unescapeToken } from "./pointer.js";
import { refOnly } from "./refs.js";
import { PROVIDER_IDS } from "./types.js";
import type { Finding, FixOptions, FixResult, JsonSchema, LintResult } from "./types.js";
import type { UnwrappedSchema } from "./unwrap.js";
import { isJsonSchema, walk } from "./walk.js";

/** Where an OpenAPI document keeps "reusable Schema Objects", and how a reference names one. */
const COMPONENTS = ["components", "schemas"] as const;
const COMPONENT_REF = "#/components/schemas/";
const DEFS_REF = "#/$defs/";

/** The schemas under `components.schemas`, or `undefined` when the document declares none. */
function componentSchemas(document: unknown): JsonSchema | undefined {
  if (!isJsonSchema(document) || !isJsonSchema(document.components)) return undefined;
  const schemas = document.components.schemas;
  return isJsonSchema(schemas) ? schemas : undefined;
}

/**
 * True for an OpenAPI 3.0 document, whose Schema Object spells a nullable value with a
 * `nullable` keyword: `null` "is not supported as a type" there. OpenAPI 3.1 dropped the
 * keyword for JSON Schema's own `type` array, so a 3.1 document is read as written.
 */
function spellsNullAsKeyword(document: unknown): boolean {
  return isJsonSchema(document) && typeof document.openapi === "string" && /^3\.0(\.|$)/.test(document.openapi);
}

/**
 * A copy of `schema` with OpenAPI 3.0's `nullable: true` written as JSON Schema writes it:
 * `{ "type": "string", "nullable": true }` becomes `{ "type": ["string", "null"] }`. The keyword
 * "only takes effect if `type` is explicitly defined within the same Schema Object", and the other
 * keywords "retain their defined behavior", so an `enum` without `null` still rules it out, as it
 * does beside a `type` array. A `nullable` without a `type`, or set to `false`, changes nothing
 * and is left as it is.
 */
function nullAsType(schema: JsonSchema): JsonSchema {
  const copy = structuredClone(schema);
  for (const { schema: node } of walk(copy)) {
    if (node.nullable !== true || typeof node.type !== "string" || node.type === "null") continue;
    node.type = [node.type, "null"];
    delete node.nullable;
  }
  return copy;
}

/** The components with `nullAsType` applied to each, which a component and an inline schema are bundled from alike. */
function nullAsTypeIn(components: JsonSchema): JsonSchema {
  return Object.fromEntries(
    Object.entries(components).map(([name, component]) => [name, isJsonSchema(component) ? nullAsType(component) : component]),
  );
}

/** The schema components of `document` as they are read: in an OpenAPI 3.0 document, with `nullable` read as a type. */
function readComponents(document: unknown): JsonSchema | undefined {
  const declared = componentSchemas(document);
  return declared !== undefined && spellsNullAsKeyword(document) ? nullAsTypeIn(declared) : declared;
}

/**
 * The type a schema that allows nothing but `null` is given in an OpenAPI 3.0 document, where
 * `nullable` "only takes effect if `type` is explicitly defined within the same Schema Object".
 * The `enum: [null]` beside it rules every string out again, so any type would do; a string is
 * the one no rule asks more of, where an object would need `additionalProperties: false`.
 */
const NULL_CARRIER = "string";

/**
 * `schema` with every `type` array of one type and `null` written the way OpenAPI 3.0 writes it,
 * `nullable: true` beside the one type, which is what `nullAsType` reads and what a fix that makes
 * a property nullable writes in a 3.0 document. A `nullable: false` beside the array is replaced,
 * since `false` is the default and "leaves the specified or default `type` unmodified", so it says
 * no more than an absent keyword does.
 *
 * A `type: "null"`, which a fix adds as an `anyOf` branch, has no spelling of its own there: 3.0
 * has no `null` type, and a `nullable` beside the `$ref` of a Reference Object is ignored. It
 * becomes `{ "type": "string", "nullable": true, "enum": [null] }`, which allows `null` and,
 * since the other keywords "retain their defined behavior", only `null`. `nullAsType` reads it
 * back as `{ "type": ["string", "null"], "enum": [null] }`. Rewrites `schema` in place.
 */
function nullAsKeyword(schema: JsonSchema): JsonSchema {
  for (const node of walk(schema)) {
    const { type } = node.schema;
    if (type === "null") {
      if (!("enum" in node.schema) && !("const" in node.schema)) {
        respell(node.schema, { type: NULL_CARRIER, nullable: true, enum: [null] });
      }
      continue;
    }
    if (!Array.isArray(type) || type.length !== 2 || !type.includes("null") || node.schema.nullable === true) continue;
    const [only] = type.filter((name) => name !== "null");
    if (typeof only !== "string" || only === "null") continue;
    respell(node.schema, { type: only, nullable: true });
  }
  return schema;
}

/** Replaces the `type` of `schema` with `spelling`, where `type` stood, and drops any `nullable` it had. */
function respell(schema: JsonSchema, spelling: JsonSchema): void {
  const entries = Object.entries(schema);
  for (const [key] of entries) delete schema[key];
  for (const [key, value] of entries) {
    if (key === "nullable") continue;
    if (key !== "type") schema[key] = value;
    else Object.assign(schema, spelling);
  }
}

/**
 * The name a `$ref` names under `prefix`, when it names one: `#/components/schemas/Pet/properties/id`
 * names the component `Pet`, and `#/$defs/Pet/properties/id` the definition `Pet`.
 */
function referencedName(ref: string, prefix: string = COMPONENT_REF): string | undefined {
  if (!ref.startsWith(prefix)) return undefined;
  const [token] = ref.slice(prefix.length).split("/");
  if (!token) return undefined;
  try {
    return unescapeToken(decodeURIComponent(token));
  } catch {
    return undefined;
  }
}

/**
 * A copy of `value` with every reference under `from` to a name `to` maps rewritten under the
 * prefix it maps to, the rest of the reference kept as it was spelled: by default a component's,
 * to the definition `bundle` copies it into.
 */
function retarget(value: unknown, to: ReadonlyMap<string, string>, from = COMPONENT_REF): unknown {
  if (Array.isArray(value)) return value.map((item) => retarget(item, to, from));
  if (!isJsonSchema(value)) return value;

  const copy: JsonSchema = {};
  for (const [key, child] of Object.entries(value)) {
    const name = key === "$ref" && typeof child === "string" ? referencedName(child, from) : undefined;
    const prefix = name === undefined ? undefined : to.get(name);
    copy[key] = prefix !== undefined ? prefix + (child as string).slice(from.length) : retarget(child, to, from);
  }
  return copy;
}

/** The names of the components `value` refers to, wherever in it the reference sits. */
function references(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) references(item, into);
  } else if (isJsonSchema(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") {
        const name = referencedName(child);
        if (name !== undefined) into.add(name);
      } else {
        references(child, into);
      }
    }
  }
  return into;
}

/** Every component `schema` reaches through its references, a component itself only when it refers back to itself. */
function reachable(components: JsonSchema, schema: unknown): string[] {
  const seen = new Set<string>();
  const queue = [...references(schema, new Set())];
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (seen.has(name) || !(name in components)) continue;
    seen.add(name);
    queue.push(...references(components[name], new Set()));
  }
  return [...seen];
}

/**
 * What a copied component is named under `$defs` when the component it is copied into already
 * defines its name there. The name is appended to it as the reference spelled it, so the
 * reference can be spelled the same way again once the copy is taken out.
 */
const RENAMED_COPY = "components.schemas.";

/**
 * One component as it would be sent on its own: the schema, with every component it reaches
 * copied under `$defs` and every `#/components/schemas/<name>` reference rewritten to
 * `#/$defs/<name>`, so the references resolve inside the schema the way a provider resolves them.
 * A copy whose name the component's own `$defs` already uses, for a copy of its own, goes under
 * `components.schemas.<name>` instead, so the references the bundle rewrote stay apart from the
 * ones the component wrote. Throws a TypeError when the component's own `$defs` already holds a
 * different schema under one of those names, because the bundle could not hold both.
 */
function bundle(components: JsonSchema, name: string): { schema: unknown; copied: string[]; copiedAs: Record<string, string> } {
  return bundleSchema(components, components[name], `Component "${name}"`);
}

/** `bundle` for any schema of the document, `label` naming it in an error. */
function bundleSchema(
  components: JsonSchema,
  component: unknown,
  label: string,
): { schema: unknown; copied: string[]; copiedAs: Record<string, string> } {
  const copied = reachable(components, component);
  if (!isJsonSchema(component) || copied.length === 0) return { schema: component, copied, copiedAs: {} };

  const own = component.$defs;
  if (own !== undefined && !isJsonSchema(own)) {
    throw new TypeError(`${label}: "$defs" must be an object to bundle the components it references into.`);
  }
  const copiedAs: Record<string, string> = {};
  const to = new Map<string, string>();
  for (const copy of copied) {
    const renamed = own !== undefined && copy in own;
    copiedAs[copy] = renamed ? RENAMED_COPY + copy : copy;
    to.set(copy, DEFS_REF + (renamed ? RENAMED_COPY : ""));
  }

  const schema = retarget(component, to) as JsonSchema;
  const defs: JsonSchema = { ...(schema.$defs as JsonSchema | undefined) };
  for (const copy of copied) {
    const definition = retarget(components[copy], to);
    const key = copiedAs[copy] as string;
    if (key !== copy && JSON.stringify(defs[copy]) !== JSON.stringify(definition)) {
      throw new TypeError(`${label}: "$defs" already defines "${copy}", the name of a component it references.`);
    }
    if (key in defs) {
      throw new TypeError(`${label}: "$defs" already defines "${key}", the name its copy of "${copy}" needs.`);
    }
    defs[key] = definition;
  }
  schema.$defs = defs;
  return { schema, copied, copiedAs };
}

/** One component of an OpenAPI document, ready to lint. */
export interface OpenApiSchema extends UnwrappedSchema {
  /** The components copied under `$defs` because this one references them. */
  copied: string[];
  /**
   * The key under `$defs` each copied component sits at: its name, or `components.schemas.<name>`
   * when the component's own `$defs` already uses that name.
   */
  copiedAs: Record<string, string>;
}

/**
 * Every schema under `components.schemas` of an OpenAPI document, each as it would be sent on its
 * own, with the components it references bundled under `$defs`. The pointer is the component's
 * place in the document, and the name is its component name. In an OpenAPI 3.0 document,
 * `nullable: true` is read as the `type` array it means: see `nullAsType`. Returns an empty array
 * when the document declares no schema components.
 */
export function openApiSchemas(document: unknown): OpenApiSchema[] {
  const components = readComponents(document);
  if (components === undefined) return [];
  return Object.keys(components).map((name) => {
    const { schema, copied, copiedAs } = bundle(components, name);
    const keys = [...COMPONENTS, name];
    return {
      schema,
      wrapper: copied.length > 0 ? "OpenAPI component, with the components it references under $defs" : "OpenAPI component",
      keys,
      kind: null,
      pointer: joinPointer("", ...keys),
      name,
      copied,
      copiedAs,
    };
  });
}

/** Where the component `name` sits in the document. */
function componentPointer(name: string): string {
  return joinPointer("", ...COMPONENTS, name);
}

/** True for a reference to a whole component, `#/components/schemas/Pet`, rather than to a part of one. */
function wholeComponent(ref: string | null): boolean {
  return ref !== null && referencedName(ref) !== undefined && !ref.slice(COMPONENT_REF.length).includes("/");
}

/**
 * The fields of a Path Item Object that hold an Operation Object, in the order the specification
 * lists them. OpenAPI 3.2 adds `query`, for the QUERY method, after `trace`.
 */
const OPERATIONS = ["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"] as const;

/** A schema an OpenAPI document declares inline, in a request body or a response, before it is bundled. */
interface InlineSchema {
  schema: JsonSchema;
  keys: string[];
  name: string;
  wrapper: string;
}

/**
 * The `schema` of one Media Type Object, unless a Reference Object stands in its place, which
 * OpenAPI 3.2 allows: it names one under `components.mediaTypes`, which is read there, and any
 * field beside its `$ref` "SHALL be ignored".
 */
function mediaTypeSchemas(media: unknown, keys: readonly string[], name: string, wrapper: string): InlineSchema[] {
  if (!isJsonSchema(media) || "$ref" in media || !isJsonSchema(media.schema)) return [];
  return [{ schema: media.schema, keys: [...keys, "schema"], name, wrapper }];
}

/**
 * The schema of each Media Type Object of a `content` map, named after its media type. A
 * Reference Object in place of the object that holds the map is no inline declaration, and is
 * skipped by the caller.
 */
function contentSchemas(content: unknown, keys: readonly string[], name: string, wrapper: string): InlineSchema[] {
  if (!isJsonSchema(content)) return [];
  return Object.entries(content).flatMap(([mediaType, media]) =>
    mediaTypeSchemas(media, [...keys, "content", mediaType], `${name}, ${mediaType}`, wrapper),
  );
}

/** The schemas a Request Body Object declares, unless a Reference Object stands in its place. */
function requestBodySchemas(body: unknown, keys: readonly string[], scope: string): InlineSchema[] {
  if (!isJsonSchema(body) || "$ref" in body) return [];
  return contentSchemas(body.content, keys, `${scope} request body`, "OpenAPI request body");
}

/** The schemas a Response Object declares, unless a Reference Object stands in its place. */
function responseSchemas(response: unknown, keys: readonly string[], scope: string): InlineSchema[] {
  if (!isJsonSchema(response) || "$ref" in response) return [];
  return contentSchemas(response.content, keys, `${scope} response`, "OpenAPI response");
}

/**
 * The schemas one Operation Object declares inline: its request body, its responses, and the
 * operations of each of its `callbacks`, which describe "a set of requests that may be initiated
 * by the API provider and the expected responses". A callback is named after the operation it
 * belongs to and its own key, then by the runtime expression that gives its URL. A Reference
 * Object in place of a callback names one under `components.callbacks`, which is read there.
 *
 * Its parameters are left out. A parameter's schema is never sent to a provider on its own: a
 * tool built from an operation makes its parameters the properties of one object, and how it
 * does so (which `in` they come from, which are required) is the tool's choice, not the
 * document's. The schema of a response header is left out for the same reason: a header is
 * never the body of anything.
 */
function operationSchemas(operation: JsonSchema, keys: readonly string[], scope: string): InlineSchema[] {
  const found = requestBodySchemas(operation.requestBody, [...keys, "requestBody"], scope);
  if (isJsonSchema(operation.responses)) {
    for (const [status, response] of Object.entries(operation.responses)) {
      found.push(...responseSchemas(response, [...keys, "responses", status], `${scope} ${status}`));
    }
  }
  if (isJsonSchema(operation.callbacks)) {
    for (const [name, callback] of Object.entries(operation.callbacks)) {
      found.push(...callbackSchemas(callback, [...keys, "callbacks", name], `${scope} callback ${name}, `));
    }
  }
  return found;
}

/**
 * The schemas the operations of one Path Item Object declare inline, each operation named by its
 * method and `where`, after `prefix`: `POST /pets` for a path, `POST webhook newPet` for a webhook.
 * Only the fields that hold an operation are read; a path item that is only a `$ref` declares
 * nothing of its own.
 *
 * The operations of OpenAPI 3.2's `additionalOperations` map come after the fixed fields. Its key
 * is "the HTTP method with the same capitalization that is to be sent in the request", so an
 * operation there is named by its key as written: `COPY /pets`.
 */
function pathItemSchemas(item: unknown, keys: readonly string[], where: string, prefix = ""): InlineSchema[] {
  if (!isJsonSchema(item)) return [];
  const fixed: [string[], string, unknown][] = OPERATIONS.map((method) => [[method], method.toUpperCase(), item[method]]);
  const additional: [string[], string, unknown][] = isJsonSchema(item.additionalOperations)
    ? Object.entries(item.additionalOperations).map(([method, operation]) => [["additionalOperations", method], method, operation])
    : [];
  return [...fixed, ...additional].flatMap(([at, method, operation]) =>
    isJsonSchema(operation) ? operationSchemas(operation, [...keys, ...at], `${prefix}${method} ${where}`) : [],
  );
}

/**
 * The schemas a Callback Object declares inline: the operations of the Path Item Object under
 * each of its runtime expressions. A Reference Object in its place declares nothing.
 */
function callbackSchemas(callback: unknown, keys: readonly string[], prefix: string): InlineSchema[] {
  if (!isJsonSchema(callback) || "$ref" in callback) return [];
  return Object.entries(callback).flatMap(([expression, item]) =>
    expression.startsWith("x-") ? [] : pathItemSchemas(item, [...keys, expression], expression, prefix),
  );
}

/** The entries of the map `document.components[field]`, or none when the document declares no such map. */
function componentsOf(document: JsonSchema, field: string): [string, unknown][] {
  const components = document.components;
  if (!isJsonSchema(components) || !isJsonSchema(components[field])) return [];
  return Object.entries(components[field]);
}

/**
 * Every request body and response an OpenAPI document declares inline, in the order the
 * document's fields are listed: the operations under `paths`, the `webhooks` of OpenAPI 3.1, and
 * the `requestBodies`, `responses`, `callbacks`, and `pathItems` kept under `components`, which a
 * Reference Object elsewhere in the document points at, and last the Media Type Objects OpenAPI
 * 3.2 keeps under `components.mediaTypes`, the content of a request body or response that is
 * declared once and referenced from each `content` map that uses it.
 */
function inlineSchemas(document: JsonSchema): InlineSchema[] {
  const found: InlineSchema[] = [];
  if (isJsonSchema(document.paths)) {
    for (const [path, item] of Object.entries(document.paths)) {
      found.push(...pathItemSchemas(item, ["paths", path], path));
    }
  }
  if (isJsonSchema(document.webhooks)) {
    for (const [name, item] of Object.entries(document.webhooks)) {
      found.push(...pathItemSchemas(item, ["webhooks", name], `webhook ${name}`));
    }
  }
  for (const [name, body] of componentsOf(document, "requestBodies")) {
    found.push(...requestBodySchemas(body, ["components", "requestBodies", name], name));
  }
  for (const [name, response] of componentsOf(document, "responses")) {
    found.push(...responseSchemas(response, ["components", "responses", name], name));
  }
  for (const [name, callback] of componentsOf(document, "callbacks")) {
    found.push(...callbackSchemas(callback, ["components", "callbacks", name], `callback ${name}, `));
  }
  for (const [name, item] of componentsOf(document, "pathItems")) {
    found.push(...pathItemSchemas(item, ["components", "pathItems", name], `path item ${name}`));
  }
  for (const [name, media] of componentsOf(document, "mediaTypes")) {
    found.push(...mediaTypeSchemas(media, ["components", "mediaTypes", name], `${name} media type`, "OpenAPI media type"));
  }
  return found;
}

/**
 * Every schema an OpenAPI document declares inline, in a request body or a response: the `schema`
 * of each media type of the request body and responses of an operation under `paths`, of an
 * operation of one of its `callbacks`, and of an operation of a `webhooks` entry, and of each
 * request body, response, callback, path item, and media type kept under `components`. The
 * operations of a path item include OpenAPI 3.2's `query` and those of its `additionalOperations`.
 * Each is returned as it would be sent on its own, with the components it references bundled under
 * `$defs` the way `openApiSchemas` bundles a component's. The name says where the schema is used,
 * such as `POST /pets request body, application/json`. In an OpenAPI 3.0 document, `nullable:
 * true` is read as the `type` array it means, in the schema and in the components bundled into it
 * alike: see `nullAsType`.
 *
 * A schema that is only a `$ref` to a component is left out, since the component is checked
 * under its own name, and so is a Reference Object in place of a request body, response,
 * callback, or media type, which names a declaration under `components` rather than making one.
 * The schemas of parameters and headers are left out too: see `operationSchemas`.
 */
export function openApiInlineSchemas(document: unknown): OpenApiSchema[] {
  if (!isJsonSchema(document)) return [];
  const components = readComponents(document) ?? {};
  const spelling = spellsNullAsKeyword(document);
  const found = inlineSchemas(document);
  return found
    .filter(({ schema }) => !wholeComponent(refOnly(schema)))
    .map(({ schema: declared, keys, name, wrapper }) => {
      const read = spelling ? nullAsType(declared) : declared;
      const { schema, copied, copiedAs } = bundleSchema(components, read, name);
      return {
        schema,
        wrapper: copied.length > 0 ? `${wrapper}, with the components it references under $defs` : wrapper,
        keys,
        kind: null,
        pointer: joinPointer("", ...keys),
        name,
        copied,
        copiedAs,
      };
    });
}

/** The component a finding in a bundle sits in, and its path inside that component. */
function copiedLocation(path: string, copiedAs: Readonly<Record<string, string>>): { name: string; path: string } | undefined {
  if (!path.startsWith("/$defs/")) return undefined;
  const [token = "", ...rest] = path.slice("/$defs/".length).split("/");
  const key = unescapeToken(token);
  const name = Object.keys(copiedAs).find((copy) => copiedAs[copy] === key);
  if (name === undefined) return undefined;
  return { name, path: rest.length > 0 ? `/${rest.join("/")}` : "" };
}

/**
 * The results of linting every component, with what a component's own report already says
 * taken out of the reports it was copied into. A bundle holds a copy of every component it
 * references, so a finding in a shared component would otherwise be reported once per
 * component that uses it. A finding only the bundle shows — one that needs the referencing
 * schema around it, such as a nesting depth reached through the reference — is kept.
 * `summarize` recounts a report after its findings change.
 */
export function withoutCopiedFindings(
  components: readonly OpenApiSchema[],
  results: readonly LintResult[],
  summarize: (findings: readonly Finding[]) => LintResult["summary"],
): LintResult[] {
  const own = new Map<string, Set<string>>();
  components.forEach((component, index) => {
    const result = results[index];
    // Only a schema component is copied into other schemas; one declared inline in a request body or response is not.
    if (component.name !== undefined && result !== undefined && component.pointer === componentPointer(component.name)) {
      own.set(component.name, new Set(result.findings.map((item) => `${item.ruleId} ${item.path}`)));
    }
  });

  return results.map((result, index) => {
    const copiedAs = components[index]?.copiedAs ?? {};
    const findings = result.findings.filter((item) => {
      const location = copiedLocation(item.path, copiedAs);
      return location === undefined || !own.get(location.name)?.has(`${item.ruleId} ${location.path}`);
    });
    return findings.length === result.findings.length ? result : { findings, summary: summarize(findings) };
  });
}

/**
 * The fixes that rewrite what a schema of the document is rather than how it is spelled, held
 * back under `fixOpenApi`. Wrapping a non-object root in `{ "result": ... }` is right for a schema
 * sent on its own, but a component is also what every `#/components/schemas/<name>` reference to
 * it means, and a schema declared inline is the body a request or response carries, so the
 * wrapped one would change the API the document describes. Wrap such a schema where it is sent
 * instead.
 */
const HELD_IN_DOCUMENT: ReadonlySet<string> = new Set(["openai/root-object"]);

/**
 * A fixed bundle turned back into the component it was made from: the copies `copiedAs` names
 * taken out of its `$defs`, and every reference the bundle pointed at one of them pointed at the
 * component again. The `$defs` goes too once it holds nothing, unless the component declared it.
 */
function unbundle(schema: JsonSchema, copiedAs: Readonly<Record<string, string>>, declared: boolean): JsonSchema {
  const copies = Object.entries(copiedAs);
  if (copies.length === 0) return schema;
  // The renamed copies first: `#/$defs/components.schemas.<name>` is no reference to `<name>`.
  const renamed = new Map(copies.filter(([name, key]) => key !== name).map(([name]) => [name, COMPONENT_REF]));
  const kept = new Map(copies.filter(([name, key]) => key === name).map(([name]) => [name, COMPONENT_REF]));
  const restored = retarget(retarget(schema, renamed, DEFS_REF + RENAMED_COPY), kept, DEFS_REF) as JsonSchema;
  if (!isJsonSchema(restored.$defs)) return restored;
  const keys = new Set(Object.values(copiedAs));
  const defs = Object.fromEntries(Object.entries(restored.$defs).filter(([key]) => !keys.has(key)));
  if (Object.keys(defs).length > 0 || declared) restored.$defs = defs;
  else delete restored.$defs;
  return restored;
}

/**
 * One schema of an OpenAPI document after `fixOpenApi`, a component or one declared inline in a
 * request body or response, the schema back in its own shape.
 */
export type FixedComponent = Omit<OpenApiSchema, "schema"> & FixResult;

/** What a schema of the document is called in an error: a component by its name, an inline one by where it is used. */
function labelOf(found: OpenApiSchema): string {
  return found.pointer === componentPointer(found.name as string) ? `Component "${found.name}"` : (found.name as string);
}

/**
 * Fixes one bundled schema of the document and turns it back into the schema it was made from:
 * see `fixOpenApi`. `own` is the schema as the document writes it, before `nullable` was read.
 */
function fixDeclared(found: OpenApiSchema, own: unknown, options: FixOptions, spelling: boolean): FixResult {
  const declared = isJsonSchema(own) && own.$defs !== undefined;
  let result: FixResult;
  try {
    result = fixExcept(found.schema, options, HELD_IN_DOCUMENT);
  } catch (error) {
    if (error instanceof TypeError) throw new TypeError(`${labelOf(found)}: ${error.message}`);
    throw error;
  }
  const applied = result.applied.filter((item) => copiedLocation(item.path, found.copiedAs) === undefined);
  const schema = unbundle(result.schema, found.copiedAs, declared);
  // Writing `nullable` back moves it next to `type`, so a schema no fix touched is kept as written.
  if (spelling) {
    return { ...result, schema: applied.length > 0 ? nullAsKeyword(schema) : (structuredClone(own) as JsonSchema), applied };
  }
  return { ...result, schema, applied };
}

/**
 * Applies every available fix to each schema under `components.schemas`, and to each schema
 * declared inline in a request body or response that `openApiInlineSchemas` reads, and puts it
 * back where it came from, so a fix lands once, in the schema it belongs to.
 *
 * Each schema is fixed as the bundle `openApiSchemas` or `openApiInlineSchemas` lints, so a fix
 * sees the components it references, and an `allOf` of one can be merged. The copies the bundle
 * made under `$defs` are then taken out again and its references pointed back at
 * `#/components/schemas/`, and the fixes made inside a copy are dropped from its report: they are
 * applied, and reported, on the component the copy was made from. What a fix inlined into the
 * schema stays in it.
 *
 * In an OpenAPI 3.0 document, a `type` of one type and `null` is written back as `nullable: true`,
 * the fixes' own included, since 3.0 has no `null` type, and the `null` branch of an `anyOf` as a
 * string that allows only `null`: see `nullAsKeyword`.
 *
 * The fix for `openai/root-object` is held back: see `HELD_IN_DOCUMENT`. Returns the rewritten
 * document, which is the input left untouched when it declares no schema to fix, one result per
 * component, and one per schema declared inline in `inline`. Throws a TypeError for a component
 * that is not a JSON object, or for a schema whose `$defs` cannot take the components it references.
 */
export function fixOpenApi(
  document: unknown,
  options: FixOptions = {},
): { document: unknown; components: FixedComponent[]; inline: FixedComponent[] } {
  const found = openApiSchemas(document);
  const inline = openApiInlineSchemas(document);
  const all = [...found, ...inline];
  if (all.length === 0) return { document, components: [], inline: [] };
  const spelling = spellsNullAsKeyword(document);

  const results = all.map((schema) => fixDeclared(schema, resolvePointer(document, schema.pointer), options, spelling));
  const selected = options.providers ?? PROVIDER_IDS;
  const remaining = withoutCopiedFindings(all, results, (findings) => summarize(findings, selected));
  const rewritten = structuredClone(document);
  const out = all.map((schema, index): FixedComponent => {
    const { schema: _bundle, ...where } = schema;
    const result = results[index] as FixResult;
    setPointer(rewritten, schema.pointer, result.schema);
    return { ...where, ...result, ...(remaining[index] as LintResult) };
  });
  return { document: rewritten, components: out.slice(0, found.length), inline: out.slice(found.length) };
}
