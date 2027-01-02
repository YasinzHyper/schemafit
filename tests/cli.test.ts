import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { run } from "../src/cli.js";

const example = (name: string): string => fileURLToPath(new URL(`../examples/${name}`, import.meta.url));

async function cli(args: string[], stdin = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await run(args, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    readStdin: async () => stdin,
    color: false,
  });
  return { code, stdout, stderr };
}

describe("cli", () => {
  it("exits 0 for a portable schema", async () => {
    const { code, stdout } = await cli([example("ticket.portable.json")]);
    expect(code).toBe(0);
    expect(stdout.match(/✔ compatible/g)).toHaveLength(3);
  });

  it("exits 1 and explains each finding", async () => {
    const { code, stdout } = await cli([example("ticket.json")]);
    expect(code).toBe(1);
    expect(stdout).toContain("#/properties/reporter");
    expect(stdout).toContain("openai/all-required");
    expect(stdout).toContain("fix:");
  });

  it("limits the check to the selected providers", async () => {
    const { code, stdout } = await cli(["-p", "gemini", example("ticket.json")]);
    expect(code).toBe(0);
    expect(stdout).toContain("Gemini");
    expect(stdout).not.toContain("OpenAI");
  });

  it("accepts comma-separated and repeated providers", async () => {
    const { stdout } = await cli(["-p", "openai,gemini", "-p", "anthropic", "-f", "json", example("ticket.portable.json")]);
    const providers = JSON.parse(stdout).files[0].summary.map((entry: { provider: string }) => entry.provider);
    expect(providers).toEqual(["openai", "gemini", "anthropic"]);
  });

  it("unwraps tool definitions and says so", async () => {
    const { code, stdout } = await cli([example("anthropic-tool.json")]);
    expect(code).toBe(1);
    expect(stdout).toContain("Anthropic tool (input_schema)");
    expect(stdout).toContain("anthropic/no-numeric-constraints");
  });

  it("reports every tool of a request body on its own", async () => {
    const { code, stdout } = await cli([example("messages-request.json")]);
    expect(code).toBe(1);
    expect(stdout).toContain("messages-request.json#/tools/1/input_schema  create_ticket");
    expect(stdout).toContain("messages-request.json#/tools/2/input_schema  search_tickets");
    // The server tool in the same array declares no schema, so it is not reported at all.
    expect(stdout).not.toContain("web_search");
    expect(stdout).toContain("openai/all-required");
  });

  it("leaves a tool the request does not send strictly out of the report", async () => {
    const { code, stdout, stderr } = await cli([example("chat-request.json")]);
    expect(code).toBe(1);
    expect(stdout).toContain("chat-request.json#/tools/0/function/parameters  create_ticket");
    expect(stdout).not.toContain("log_event");
    expect(stderr).toContain('skipped log_event — "strict": false');
    expect(stderr).toContain("--all-tools");
  });

  it("--all-tools reports the non-strict tool too", async () => {
    const { code, stdout, stderr } = await cli(["--all-tools", example("chat-request.json")]);
    expect(code).toBe(1);
    expect(stdout).toContain("chat-request.json#/tools/1/function/parameters  log_event");
    expect(stdout).toContain("openai/undocumented-keyword");
    expect(stderr).not.toContain("skipped");
  });

  it("checks a tool that says nothing about strict, which the Responses API may normalize", async () => {
    // Every tool of messages-request.json omits "strict"; omitting it is not opting out.
    const { stdout, stderr } = await cli(["-f", "json", example("messages-request.json")]);
    expect((JSON.parse(stdout).files as unknown[]).length).toBeGreaterThan(1);
    expect(stderr).not.toContain("skipped");
  });

  it("says so and exits 0 when every schema of a document opts out of strictness", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const body = join(dir, "request.json");
    const tool = { name: "log_event", strict: false, input_schema: { type: "object", properties: {} } };
    await writeFile(body, JSON.stringify({ model: "claude-opus-5-5", messages: [], tools: [tool, tool] }));

    const { code, stdout, stderr } = await cli([body]);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("skipped every schema it declares");

    const { code: all, stdout: reported } = await cli(["--all-tools", body]);
    expect(all).toBe(1);
    expect(reported).toContain("anthropic/additional-properties-false");
  });

  it("--fix leaves a non-strict tool's constraints alone, and --all-tools rewrites them", async () => {
    const { code, stdout, stderr } = await cli(["--fix", "-p", "anthropic", example("chat-request.json")]);
    expect(code).toBe(0);
    const tools = (JSON.parse(stdout) as { tools: { function: { parameters: Record<string, unknown> } }[] }).tools;
    // The audit log's message keeps the length Anthropic's strict subset would have dropped.
    expect(tools[1]?.function.parameters.properties).toMatchObject({ message: { minLength: 1, maxLength: 200 } });
    expect(tools[0]?.function.parameters).toMatchObject({ additionalProperties: false });
    expect(stderr).toContain('skipped log_event — "strict": false');

    const { stdout: all } = await cli(["--fix", "--all-tools", "-p", "anthropic", example("chat-request.json")]);
    const rewritten = (JSON.parse(all) as { tools: { function: { parameters: { properties: Record<string, Record<string, unknown>> } } }[] }).tools;
    expect(rewritten[1]?.function.parameters.properties.message).not.toHaveProperty("minLength");
    expect(rewritten[1]?.function.parameters.properties.message?.description).toContain("at least 1");
  });

  it("names each schema of a request body in the JSON output", async () => {
    const { stdout } = await cli(["-f", "json", example("messages-request.json")]);
    const files = JSON.parse(stdout).files as { file: string; pointer: string; name: string }[];
    expect(files.map(({ pointer, name }) => `${pointer} ${name}`)).toEqual([
      "/tools/1/input_schema create_ticket",
      "/tools/2/input_schema search_tickets",
    ]);
    expect(new Set(files.map(({ file }) => file)).size).toBe(1);
  });

  it("names a document that holds a single schema by its file alone", async () => {
    // The pointer is only what tells several reports on one file apart, so a file holding one
    // schema is reported exactly as it was before a document could hold several: no pointer,
    // whether the schema sat in a wrapper or not. Only the tool's name is new beside it.
    const { stdout } = await cli([example("anthropic-tool.json")]);
    expect(stdout).toContain("anthropic-tool.json  get_weather  (Anthropic tool (input_schema))");
    expect(stdout).not.toContain("anthropic-tool.json#");

    const { stdout: json } = await cli(["-f", "json", example("anthropic-tool.json")]);
    const [file] = JSON.parse(json).files as { name: string; pointer?: string }[];
    expect(file?.name).toBe("get_weather");
    expect(file).not.toHaveProperty("pointer");
  });

  it("--fix rewrites every tool of a request body and leaves the rest of the body alone", async () => {
    const { code, stdout, stderr } = await cli(["--fix", example("messages-request.json")]);
    expect(code).toBe(0);
    const body = JSON.parse(stdout);
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.messages).toHaveLength(1);
    expect(body.tools[0]).toEqual({ type: "web_search_20260209", name: "web_search" });
    expect(body.tools[1].input_schema).toMatchObject({
      additionalProperties: false,
      required: ["title", "category", "assignee"],
      properties: { assignee: { type: ["string", "null"], description: expect.any(String) } },
    });
    // One report per schema, the untouched one included.
    expect(stderr.match(/create_ticket|search_tickets/g)).toEqual(["create_ticket", "search_tickets"]);
    expect(stderr).toContain("Nothing to fix");
  });

  it("lints and fixes the schema of a Gemini request that lists its response formats", async () => {
    const body = JSON.stringify({
      model: "gemini-3.8-flash",
      input: "Extract the ticket.",
      response_format: [
        {
          type: "text",
          mime_type: "application/json",
          schema: { type: "object", properties: { id: { type: "string", pattern: "^T-" } } },
        },
      ],
    });
    const lint = await cli(["-p", "gemini", "-"], body);
    expect(lint.stdout).toContain("<stdin>  (output format (schema))");
    expect(lint.stdout).toContain('"pattern" is outside the documented subset');

    const { stdout } = await cli(["--fix", "-p", "openai", "-"], body);
    const fixed = JSON.parse(stdout);
    expect(fixed.model).toBe("gemini-3.8-flash");
    expect(fixed.response_format).toHaveLength(1);
    expect(fixed.response_format[0]).toMatchObject({ type: "text", mime_type: "application/json" });
    expect(fixed.response_format[0].schema).toMatchObject({ additionalProperties: false, required: ["id"] });
  });

  it("reports every tool of a captured MCP tools/list response", async () => {
    const { code, stdout } = await cli([example("mcp-tools-list.json")]);
    expect(code).toBe(1);
    expect(stdout).toContain("mcp-tools-list.json#/result/tools/0/inputSchema  create_note");
    expect(stdout).toContain("mcp-tools-list.json#/result/tools/1/inputSchema  search_notes");
    expect(stdout).toContain("MCP tool (inputSchema)");
    expect(stdout).toContain("anthropic/no-numeric-constraints");
  });

  it("--fix rewrites a captured MCP response and leaves the envelope whole", async () => {
    const response = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      result: { tools: [{ name: "f", inputSchema: { type: "object", properties: {} } }], nextCursor: "c" },
    });
    const { stdout } = await cli(["--fix", "-p", "anthropic", "-"], response);
    expect(JSON.parse(stdout)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        tools: [{ name: "f", inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
        nextCursor: "c",
      },
    });
  });

  it("reports every tool of every response in a captured JSON-RPC batch", async () => {
    const batch = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "create_note", inputSchema: { type: "object", properties: { title: { type: "string", maxLength: 120 } }, required: ["title"] } }] } },
      { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "search_notes", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] } },
    ]);
    const { code, stdout } = await cli(["-p", "anthropic", "-"], batch);
    expect(code).toBe(1);
    expect(stdout).toContain("<stdin>#/0/result/tools/0/inputSchema  create_note");
    expect(stdout).toContain("<stdin>#/1/result/tools/0/inputSchema  search_notes");
    expect(stdout).toContain("MCP tool (inputSchema)");
    // The envelopes themselves are never linted: a message is not a schema that is missing
    // "additionalProperties", and before batches were read as batches both were reported as one.
    expect(stdout).not.toContain("#/0  ");
    expect(stdout).not.toContain("#/1  ");
  });

  it("measures the request-wide limits of a batch per message", async () => {
    const tool = (name: string, count: number) => ({
      name,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { type: "string" }])),
        additionalProperties: false,
      },
    });
    const within = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: { tools: [tool("a", 13)] } },
      { jsonrpc: "2.0", id: 2, result: { tools: [tool("b", 13)] } },
    ]);
    const quiet = await cli(["-p", "anthropic", "-"], within);
    expect(quiet.code).toBe(0);
    expect(quiet.stdout).not.toContain("optional-parameters-limit");

    const over = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: { tools: [tool("a", 13)] } },
      { jsonrpc: "2.0", id: 2, result: { tools: [tool("b", 13), tool("c", 13)] } },
    ]);
    const { code, stdout } = await cli(["-p", "anthropic", "-"], over);
    expect(code).toBe(1);
    expect(stdout).toContain("<stdin>#/1  (the tools of this message, as one request)");
    expect(stdout).toContain("2 strict schemas have 26 optional parameters; the request-wide limit is 24 (b 13, c 13)");
    expect(stdout).not.toContain("<stdin>#/0  (");
  });

  it("--fix rewrites every response of a batch and leaves the batch whole", async () => {
    const batch = JSON.stringify([
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } },
      { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "f", inputSchema: { type: "object", properties: {} } }] } },
    ]);
    const { stdout } = await cli(["--fix", "-p", "anthropic", "-"], batch);
    expect(JSON.parse(stdout)).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } },
      {
        jsonrpc: "2.0",
        id: 2,
        result: { tools: [{ name: "f", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] },
      },
    ]);
  });

  it("names each message of a JSON-RPC batch that declares no schema", async () => {
    const batch = JSON.stringify([
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } },
      { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
    ]);
    const { code, stderr } = await cli(["-"], batch);
    expect(code).toBe(2);
    expect(stderr).toContain("<stdin> is a JSON-RPC batch of 2 messages, none of which declares a schema");
    expect(stderr).toContain('an error response (error -32601: "Method not found")');
    expect(stderr).toContain('a notification of "notifications/tools/list_changed"');
    expect(stderr).not.toContain("holds no schema to check");
  });

  it("counts the messages of a long batch it does not name one by one", async () => {
    const batch = JSON.stringify(
      Array.from({ length: 6 }, (_unused, index) => ({ jsonrpc: "2.0", id: index, method: "tools/call" })),
    );
    const { code, stderr } = await cli(["-"], batch);
    expect(code).toBe(2);
    expect(stderr).toContain("is a JSON-RPC batch of 6 messages");
    expect(stderr).toContain("and 3 more");
  });

  it("names the failure of a JSON-RPC error response, rather than linting the envelope", async () => {
    const error = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
    const { code, stderr } = await cli(["-"], error);
    expect(code).toBe(2);
    expect(stderr).toContain("<stdin> is a JSON-RPC error response");
    expect(stderr).toContain('error -32601: "Method not found"');
    expect(stderr).not.toContain("holds no schema to check");
  });

  it("names the method a JSON-RPC request or notification calls", async () => {
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const call = await cli(["-"], request);
    expect(call.code).toBe(2);
    expect(call.stderr).toContain('<stdin> is a JSON-RPC request for "tools/list"');

    const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    const notified = await cli(["-"], notification);
    expect(notified.code).toBe(2);
    expect(notified.stderr).toContain('is a JSON-RPC notification of "notifications/tools/list_changed"');
  });

  it("says a JSON-RPC result declares no schema when it is some other method's payload", async () => {
    const result = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "72F" }] } });
    const { code, stderr } = await cli(["-"], result);
    expect(code).toBe(2);
    expect(stderr).toContain("its result declares no schema");
    expect(stderr).toContain('"inputSchema"');
  });

  it("names a JSON-RPC message under --fix too, which reads the same documents", async () => {
    const error = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } });
    const { code, stderr } = await cli(["--fix", "-"], error);
    expect(code).toBe(2);
    expect(stderr).toContain('error -32602: "Invalid params"');
  });

  it("exits 2 when a document holds no schema at all", async () => {
    const body = JSON.stringify({ tools: [{ type: "web_search_20260209", name: "web_search" }] });
    const { code, stderr } = await cli(["-"], body);
    expect(code).toBe(2);
    expect(stderr).toContain("holds no schema to check");
  });

  it("names the schema a document holds several of when one is not an object", async () => {
    const { code, stderr } = await cli(["-"], JSON.stringify({ tools: [{ name: "f", input_schema: true }] }));
    expect(code).toBe(2);
    expect(stderr).toContain("<stdin> at #/tools/0/input_schema: Schema must be a JSON object.");
  });

  it("reads a schema from stdin", async () => {
    const { code, stdout } = await cli(["-", "--format", "json"], '{"type":"array"}');
    expect(code).toBe(1);
    const report = JSON.parse(stdout);
    expect(report.files[0].file).toBe("<stdin>");
    expect(report.files[0].findings[0].ruleId).toBe("openai/root-object");
  });

  it("--quiet hides warnings", async () => {
    const { stdout } = await cli(["--quiet", "-p", "gemini", example("ticket.json")]);
    expect(stdout).not.toContain("warn");
    expect(stdout).toContain("✔ compatible");
  });

  it("--max-warnings turns warnings into a failure", async () => {
    const { code, stderr } = await cli(["--max-warnings", "0", "-p", "gemini", example("ticket.json")]);
    expect(code).toBe(1);
    expect(stderr).toContain("--max-warnings");
  });

  it("lists rules", async () => {
    const { code, stdout } = await cli(["rules", "-p", "anthropic"]);
    expect(code).toBe(0);
    expect(stdout).toContain("anthropic/no-recursive-schemas");
    expect(stdout).not.toContain("openai/");
    expect(stdout).toMatch(/anthropic\/optional-parameters-limit.*\[request\]/);
  });

  it("reports the limits a request body exceeds together, not tool by tool", async () => {
    // Four tools of seven optional parameters each: the docs' own case for the request-wide
    // limit, where no single tool looks complex and the request is over it anyway.
    const tool = (index: number): unknown => ({
      name: `tool_${index}`,
      strict: true,
      input_schema: {
        type: "object",
        properties: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`p${i}`, { type: "string" }])),
        required: [],
        additionalProperties: false,
      },
    });
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const body = join(dir, "request.json");
    await writeFile(body, JSON.stringify({ model: "claude-opus-5-5", messages: [], tools: [0, 1, 2, 3].map(tool) }));

    const { code, stdout } = await cli(["-p", "anthropic", body]);
    expect(code).toBe(1);
    // Every tool on its own fits; the request does not.
    expect(stdout.match(/✔ compatible/g)).toHaveLength(4);
    expect(stdout).toContain("request.json  (the request as a whole)");
    expect(stdout).toContain("anthropic/optional-parameters-limit");
    expect(stdout).toContain("28 optional parameters");

    const json = JSON.parse((await cli(["-p", "anthropic", "-f", "json", body])).stdout);
    expect(json.files.at(-1)).toMatchObject({ scope: "request", summary: [{ provider: "anthropic", errors: 1 }] });
  });

  it("reports a single schema's own limits in its own block", async () => {
    const schema = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, { type: "string" }])),
      required: [],
      additionalProperties: false,
    };
    const { code, stdout } = await cli(["-p", "anthropic", "-"], JSON.stringify(schema));
    expect(code).toBe(1);
    expect(stdout).toContain("anthropic/optional-parameters-limit");
    expect(stdout).toContain("The schema has 25 optional parameters");
    expect(stdout).not.toContain("the request as a whole");
  });

  it.each([
    [["--provider", "llama", "x.json"], "Unknown provider"],
    [["--format", "xml", "x.json"], "Unknown format"],
    [["--nope"], "--nope"],
    [["does-not-exist.json"], "Cannot read"],
    [["--max-warnings", "many", "x.json"], "non-negative integer"],
  ])("exits 2 on bad usage: %j", async (args, message) => {
    const { code, stderr } = await cli(args);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
  });

  it("exits 2 on invalid JSON and on non-object schemas", async () => {
    expect((await cli(["-"], "{nope")).code).toBe(2);
    expect((await cli(["-"], "true")).code).toBe(2);
  });

  it("--fix writes the rewritten schema to stdout and the changes to stderr", async () => {
    const { code, stdout, stderr } = await cli(["--fix", "-p", "openai", "-"], '{"type":"object","properties":{}}');
    expect(JSON.parse(stdout)).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(stderr).toContain("openai/additional-properties-false");
    expect(stderr).toContain('Set "additionalProperties": false.');
    expect(code).toBe(0);
  });

  it("--fix keeps the wrapper the schema came in", async () => {
    const tool = JSON.stringify({ name: "f", input_schema: { type: "object", properties: {} } });
    const { stdout } = await cli(["--fix", "-p", "anthropic", "-"], tool);
    expect(JSON.parse(stdout)).toEqual({
      name: "f",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    });
  });

  it("--fix exits 1 and lists what it could not fix", async () => {
    const schema = '{"type":"object","properties":{"a":{"allOf":[{"type":"string"},{"type":"number"}]}},"required":["a"]}';
    const { code, stderr } = await cli(["--fix", "-p", "openai", "-"], schema);
    expect(code).toBe(1);
    expect(stderr).toContain("openai/unsupported-composition");
    expect(stderr).toContain("No automatic rewrite");
  });

  it("--fix rewrites oneOf to anyOf", async () => {
    const schema = '{"type":"object","properties":{"a":{"oneOf":[{"type":"string"}]}},"required":["a"]}';
    const { code, stdout, stderr } = await cli(["--fix", "-p", "openai", "-"], schema);
    expect(JSON.parse(stdout).properties.a).toEqual({ anyOf: [{ type: "string" }] });
    expect(stderr).toContain("openai/no-one-of");
    expect(code).toBe(0);
  });

  it("--fix requires the optional properties and makes them nullable", async () => {
    const schema = '{"type":"object","properties":{"a":{"type":"string"}},"additionalProperties":false}';
    const { code, stdout, stderr } = await cli(["--fix", "-p", "openai", "-"], schema);
    expect(JSON.parse(stdout)).toEqual({
      type: "object",
      properties: { a: { type: ["string", "null"] } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(stderr).toContain("openai/all-required");
    expect(code).toBe(0);
  });

  it("--fix --out writes to a file", async () => {
    const out = join(await mkdtemp(join(tmpdir(), "schemafit-")), "fixed.json");
    const { code, stdout } = await cli(["--fix", "-p", "openai", "--out", out, "-"], '{"type":"object","properties":{}}');
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ additionalProperties: false });
  });

  it("--fix --write rewrites each file in place and leaves the ones no fix touched alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const loose = join(dir, "loose.json");
    const fitting = join(dir, "fitting.json");
    // Written with its own formatting, so an untouched file is recognisable byte for byte.
    const original = '{\n    "type": "object",\n    "properties": {},\n    "additionalProperties": false\n}';
    await writeFile(loose, '{"type":"object","properties":{}}');
    await writeFile(fitting, original);

    const { code, stdout, stderr } = await cli(["--fix", "-p", "openai", "--write", loose, fitting]);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(JSON.parse(await readFile(loose, "utf8"))).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(await readFile(fitting, "utf8")).toBe(original);
    expect(stderr).toContain("openai/additional-properties-false");
    expect(stderr).toContain("Nothing to fix");
    expect(stderr).toContain("rewrote 1 of 2 files");
  });

  it("--fix --write rewrites a request body in place and counts it once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const body = join(dir, "request.json");
    await writeFile(body, await readFile(example("messages-request.json"), "utf8"));

    const { code, stderr } = await cli(["--fix", "--write", body]);
    expect(code).toBe(0);
    const fixed = JSON.parse(await readFile(body, "utf8"));
    expect(fixed.tools[1].input_schema.additionalProperties).toBe(false);
    expect(fixed.tools[2].input_schema).toEqual(JSON.parse(await readFile(example("messages-request.json"), "utf8")).tools[2].input_schema);
    // One file, two reports: the count is of files, not of schemas.
    expect(stderr).not.toContain("rewrote");

    // A second run has nothing left to change, so the file is not written again.
    const again = await cli(["--fix", "--write", body]);
    expect(again.stderr.match(/Nothing to fix/g)).toHaveLength(2);
  });

  it("--fix --write writes nothing when one of the files cannot be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const loose = join(dir, "loose.json");
    const broken = join(dir, "broken.json");
    await writeFile(loose, '{"type":"object","properties":{}}');
    await writeFile(broken, "{nope");

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", loose, broken]);
    expect(code).toBe(2);
    expect(stderr).toContain("not valid JSON");
    expect(await readFile(loose, "utf8")).toBe('{"type":"object","properties":{}}');
  });

  it("expands a file pattern the shell passed through as written", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await writeFile(join(dir, "a.json"), '{"type":"object","properties":{},"additionalProperties":false}');
    await writeFile(join(dir, "b.json"), '{"type":"object","properties":{}}');
    await writeFile(join(dir, "notes.txt"), "not a schema");

    const { code, stdout } = await cli(["-p", "openai", "-f", "json", `${dir}/*.json`, `${dir}/[ab].json`]);
    expect(code).toBe(1);
    // Sorted, and a file both patterns match is reported once.
    expect(JSON.parse(stdout).files.map((file: { file: string }) => file.file)).toEqual([`${dir}/a.json`, `${dir}/b.json`]);
  });

  it("reads a path that exists as that path, even when its name holds a wildcard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await writeFile(join(dir, "tool[1].json"), '{"type":"object","properties":{},"additionalProperties":false}');
    await writeFile(join(dir, "t.json"), '{"type":"object","properties":{}}');

    const { code, stdout } = await cli(["-p", "openai", "-f", "json", join(dir, "tool[1].json")]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).files.map((file: { file: string }) => file.file)).toEqual([join(dir, "tool[1].json")]);
  });

  it("fails on a pattern that matches no file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const { code, stderr } = await cli([`${dir}/*.json`]);
    expect(code).toBe(2);
    expect(stderr).toContain(`No file matches ${dir}/*.json.`);
  });

  it("expands a brace expression into a pattern per alternative", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await mkdir(join(dir, "tools"));
    await mkdir(join(dir, "schemas"));
    await writeFile(join(dir, "tools", "a.json"), '{"type":"object","properties":{},"additionalProperties":false}');
    await writeFile(join(dir, "schemas", "b.json"), '{"type":"object","properties":{}}');

    const { code, stdout } = await cli(["-p", "openai", "-f", "json", `${dir}/{tools,schemas}/*.json`]);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).files.map((file: { file: string }) => file.file)).toEqual([
      `${dir}/tools/a.json`,
      `${dir}/schemas/b.json`,
    ]);
  });

  it("fails on an alternative of a brace expression that matches no file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await mkdir(join(dir, "tools"));
    await writeFile(join(dir, "tools", "a.json"), "{}");
    const { code, stderr } = await cli([`${dir}/{tools,tool}/*.json`]);
    expect(code).toBe(2);
    expect(stderr).toContain(`No file matches ${dir}/tool/*.json, which ${dir}/{tools,tool}/*.json expands to.`);
  });

  it("expands a sequence expression into a pattern per term", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await writeFile(join(dir, "tool01.json"), '{"type":"object","properties":{},"additionalProperties":false}');
    await writeFile(join(dir, "tool02.json"), '{"type":"object","properties":{}}');
    await writeFile(join(dir, "tool03.json"), '{"type":"object","properties":{}}');

    const { code, stdout } = await cli(["-p", "openai", "-f", "json", `${dir}/tool{01..02}.json`]);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).files.map((file: { file: string }) => file.file)).toEqual([
      `${dir}/tool01.json`,
      `${dir}/tool02.json`,
    ]);
  });

  it("fails on a term of a sequence expression that matches no file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await mkdir(join(dir, "v1"));
    await writeFile(join(dir, "v1", "a.json"), "{}");
    const { code, stderr } = await cli([`${dir}/v{1..2}/*.json`]);
    expect(code).toBe(2);
    expect(stderr).toContain(`No file matches ${dir}/v2/*.json, which ${dir}/v{1..2}/*.json expands to.`);
  });

  it("reads a path whose sequence bash leaves as text as that path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await writeFile(join(dir, "tool{1..3000000000}.json"), '{"type":"object","properties":{},"additionalProperties":false}');
    expect((await cli(["-p", "openai", `${dir}/tool{1..3000000000}.json`])).code).toBe(0);

    const { code, stderr } = await cli(["-p", "openai", `${dir}/tool{0..9223372036854775807}.json`]);
    expect(code).toBe(2);
    expect(stderr).toContain(`Cannot read ${dir}/tool{0..9223372036854775807}.json: ENOENT`);
  });

  it("fails on a pattern that expands to more patterns than schemafit expands, naming it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const { code, stderr } = await cli(["-p", "openai", `${dir}/tool{1..150000000}.json`]);
    expect(code).toBe(2);
    expect(stderr).toBe(
      `schemafit: ${dir}/tool{1..150000000}.json expands to 150000000 patterns; schemafit expands a pattern into at most 100000.\n` +
        'Run "schemafit --help" for usage.\n',
    );
  });

  it("reads a file named like a pattern that expands to too many patterns as that file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await writeFile(join(dir, "tool{1..150000000}.json"), '{"type":"object","properties":{},"additionalProperties":false}');
    expect((await cli(["-p", "openai", `${dir}/tool{1..150000000}.json`])).code).toBe(0);
  });

  it("--fix --write rewrites every file a pattern matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await mkdir(join(dir, "tools"));
    await writeFile(join(dir, "tools", "a.json"), '{"type":"object","properties":{}}');
    await writeFile(join(dir, "b.json"), '{"type":"object","properties":{}}');

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", `${dir}/**/*.json`]);
    expect(code).toBe(0);
    expect(stderr).toContain("rewrote 2 of 2 files");
    expect(JSON.parse(await readFile(join(dir, "tools", "a.json"), "utf8")).additionalProperties).toBe(false);
  });

  it("--fix without --write still takes one file when a pattern matches several", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    await writeFile(join(dir, "a.json"), "{}");
    await writeFile(join(dir, "b.json"), "{}");
    const { code, stderr } = await cli(["--fix", `${dir}/*.json`]);
    expect(code).toBe(2);
    expect(stderr).toContain("add --write to rewrite several in place");
  });

  it("--fix --prune-unused-defs drops a definition nothing references", async () => {
    const schema = JSON.stringify({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
      $defs: { legacy: { type: "string" } },
    });

    const kept = await cli(["--fix", "-p", "openai", "-"], schema);
    expect(JSON.parse(kept.stdout)).toHaveProperty("$defs");
    expect(kept.stderr).toContain("Nothing to fix");

    const { code, stdout, stderr } = await cli(["--fix", "-p", "openai", "--prune-unused-defs", "-"], schema);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).not.toHaveProperty("$defs");
    expect(stderr).toContain("--prune-unused-defs");
    expect(stderr).toContain("Remove #/$defs/legacy, which nothing references.");
  });

  it("--fix rewrites for every provider when none is named", async () => {
    const schema = '{"type":"object","properties":{"a":{"type":"string","minLength":3}},"required":["a"]}';
    const { code, stdout, stderr } = await cli(["--fix", "-"], schema);
    expect(JSON.parse(stdout)).toEqual({
      type: "object",
      properties: { a: { type: "string", description: "Must be at least 3 characters long." } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(stderr).toContain("anthropic/no-string-length");
    expect(stderr).toContain("openai/additional-properties-false");
    expect(stderr.match(/✔ compatible/g)).toHaveLength(3);
    expect(code).toBe(0);
  });

  it("--fix keeps a constraint the named provider supports", async () => {
    const schema = '{"type":"object","properties":{"a":{"type":"string","minLength":3}},"required":["a"]}';
    const { stdout } = await cli(["--fix", "-p", "openai", "-"], schema);
    expect(JSON.parse(stdout).properties.a).toEqual({ type: "string", minLength: 3 });
  });

  it("--fix reports every selected provider that is still incompatible", async () => {
    const { code, stderr } = await cli(["--fix", "-p", "openai,anthropic", example("ticket.json")]);
    expect(code).toBe(1);
    expect(stderr).toContain("OpenAI     ✔ compatible");
    expect(stderr).toContain("anthropic/no-recursive-schemas");
    expect(stderr).not.toContain("Gemini");
  });

  it("--fix says nothing to do for a schema that already fits", async () => {
    const { code, stderr } = await cli(["--fix", "-p", "openai", example("ticket.portable.json")]);
    expect(code).toBe(0);
    expect(stderr).toContain("Nothing to fix");
  });

  it("reads a schema written in YAML", async () => {
    const { code, stdout } = await cli([example("agent-tools.yaml")]);
    expect(code).toBe(1);
    expect(stdout).toContain("agent-tools.yaml#/0/input_schema  create_ticket");
    expect(stdout).toContain("agent-tools.yaml#/1/input_schema  search_tickets");
    expect(stdout).toContain("openai/all-required");
    expect(stdout).toContain("anthropic/no-numeric-constraints");
  });

  it("reads YAML from stdin, which has no name to read the format off", async () => {
    const yaml = "type: object\nproperties:\n  title:\n    type: string\nrequired: [title]\n";
    const { code, stdout } = await cli(["-p", "openai", "-"], yaml);
    expect(code).toBe(1);
    expect(stdout).toContain("<stdin>");
    expect(stdout).toContain("openai/additional-properties-false");
  });

  it("rewrites a YAML schema as JSON and says so", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const out = join(dir, "tools.json");

    const { code, stderr } = await cli(["--fix", example("agent-tools.yaml"), "--out", out]);
    expect(code).toBe(0);
    expect(stderr).toContain("read as YAML, rewritten as JSON");
    expect(stderr).toContain('Remove "minimum" and state it in "description"');

    // The block scalar of the first tool's description survives the round trip as its text,
    // and the comment line that follows it stays a comment rather than joining the scalar.
    // The second tool's folded block keeps the line breaks of its more indented lines and
    // folds the prose around them.
    const tools = JSON.parse(await readFile(out, "utf8")) as Array<{ name: string; description: string }>;
    expect(tools.map(({ name }) => name)).toEqual(["create_ticket", "search_tickets"]);
    expect(tools[0]?.description).toBe(
      "Open a support ticket for the customer.\nCall it once per issue, after the customer has confirmed the summary.\n",
    );
    expect(tools[1]?.description).toBe(
      "Find tickets by text, so the agent can point at an existing one instead of opening a duplicate." +
        " Two words beat one:\n\n  billing refund      good\n  refund              too broad\n\n" +
        'The more indented lines above keep their own line breaks, which is what ">" does with them.',
    );
    expect((await cli([out])).code).toBe(0);
  });

  it("--fix --write rewrites a YAML file in place as YAML, its sequences at their keys' indentation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(file, "type: object\nproperties:\n  status:\n    oneOf:\n    - const: open\n    - const: closed\nrequired: [status]\n");

    const { code, stdout, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).not.toContain("rewritten as JSON");
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  status:
    anyOf:
    - const: open
    - const: closed
required: [status]
additionalProperties: false
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write lists the null a fix adds to an enum in a YAML file as a null, not as a string", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      "type: object\nproperties:\n  status:\n    type: string\n    enum: [open, closed]\nrequired: []\nadditionalProperties: false\n",
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).toContain('Add status to "required", and "null" to the type of status, and to the enum of status.');
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  status:
    type: [string, "null"]
    enum: [open, closed, null]
required: [status]
additionalProperties: false
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write keeps each sequence of a YAML file as the file wrote it, where it writes them both ways", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
required:
- status
properties:
  status:
    oneOf:
      - const: open
      - const: closed
  tags:
    type: array
    items: {type: string}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The oneOf the rename makes an anyOf keeps its own indentation, not the one of the file's
    // first sequence, and the required list it extends stays one key to a line.
    expect(await readFile(file, "utf8")).toBe(`type: object
required:
- status
- tags
properties:
  status:
    anyOf:
      - const: open
      - const: closed
  tags:
    type: [array, "null"]
    items: {type: string}
additionalProperties: false
`);
  });

  it("--fix --write writes the lists a fix adds one item to a line, where a YAML file writes every list that way", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    // What yaml.safe_dump(schema, default_flow_style=False) writes.
    await writeFile(
      file,
      `properties:
  limit:
    description: How many tickets to return.
    type: integer
  status:
    enum:
    - open
    - closed
    type: string
required:
- status
type: object
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The type list that makes limit nullable has no style of its own in the file, so it takes the
    // one every list of the file has, at its key's indentation like the others.
    expect(await readFile(file, "utf8")).toBe(`properties:
  limit:
    description: How many tickets to return.
    type:
    - integer
    - "null"
  status:
    enum:
    - open
    - closed
    type: string
required:
- status
- limit
type: object
additionalProperties: false
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write leaves the required lists of examples/agent-tools.yaml as the file writes them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "agent-tools.yaml");
    await writeFile(file, await readFile(example("agent-tools.yaml"), "utf8"));

    expect((await cli(["--fix", "--write", file])).code).toBe(0);
    const written = await readFile(file, "utf8");
    expect(written).toContain("    required:\n    - title\n    - priority\n    - assignee\n    additionalProperties: false\n");
    expect(written).toContain("    required:\n      - query\n      - status\n      - limit\n    additionalProperties: false\n");
  });

  it("--fix --write keeps the comments of a YAML file on the entries they belong to", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `# Kept by hand.
type: object # always an object
properties:
  # What the ticket is about.
  title: {type: string} # one line
  priority:
    type: integer
    description: 1 is a question, 5 is an outage.
required: [title] # priority is optional
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(await readFile(file, "utf8")).toBe(`# Kept by hand.
type: object # always an object
properties:
  # What the ticket is about.
  title: {type: string} # one line
  priority:
    type: [integer, "null"]
    description: 1 is a question, 5 is an outage.
required: [title, priority] # priority is optional
additionalProperties: false
`);
  });

  it("--fix --write leaves the descriptions of a YAML file that start with - or . plain, on the lines the file wrapped them on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  limit:
    type: integer
    description: -1 means no limit, 0 means
      the server default.
  exclude:
    type: array
    items: {type: string}
    description: .env files are skipped either way.
    examples:
    - -node_modules
required: [exclude]
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  limit:
    type: [integer, "null"]
    description: -1 means no limit, 0 means
      the server default.
  exclude:
    type: array
    items: {type: string}
    description: .env files are skipped either way.
    examples:
    - -node_modules
required: [exclude, limit]
additionalProperties: false
`);
  });

  it("--fix --write leaves the descriptions of a YAML file that start with ~, <, or : plain, on the lines the file wrapped them on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  config:
    type: string
    description: ~/.config/app.json is read first, then
      the project's own file.
  limit:
    type: integer
    description: <= 5 items per page.
  selector:
    type: string
    description: :root and :host are matched as well.
    examples:
    - :root
    - ?q=term
required: [config, selector]
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  config:
    type: string
    description: ~/.config/app.json is read first, then
      the project's own file.
  limit:
    type: [integer, "null"]
    description: <= 5 items per page.
  selector:
    type: string
    description: :root and :host are matched as well.
    examples:
    - :root
    - ?q=term
required: [config, selector, limit]
additionalProperties: false
`);
  });

  it("--fix --write keeps the flow mappings of a YAML file on their lines, changing only the ones a fix touches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  id: { type: string }
  status: { type: string, enum: [open, closed] }
  owner:
    anyOf: [{ type: string }, { type: integer }]
  kind:
    oneOf: [{ const: bug }, { const: task }]
  tags:
    type: array
    items: { type: string, format: email }
required: [id, status, kind, tags]
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The branch openai/all-required adds goes inside the brackets, spaced as the file spaces its
    // braces, and the oneOf openai/no-one-of renames keeps its line as anyOf.
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  id: { type: string }
  status: { type: string, enum: [open, closed] }
  owner:
    anyOf: [{ type: string }, { type: integer }, { type: "null" }]
  kind:
    anyOf: [{ const: bug }, { const: task }]
  tags:
    type: array
    items: { type: string, format: email }
required: [id, status, kind, tags, owner]
additionalProperties: false
`);
  });

  it("--fix --write keeps the flow collections a YAML file spread over lines on those lines, as Prettier formats them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    const spread = `type: object
properties:
  status:
    {
      oneOf:
        [
          {
            type: string,
            description: "Where the ticket stands, as the help desk shows it",
          },
          { type: integer, description: The status code },
        ],
    }
  tags:
    {
      type: array,
      items:
        {
          type: string,
          enum: [billing, outage, feature-request, account, security],
        },
    }
`;
    await writeFile(file, `${spread}  note: { type: string }\nrequired: [status, tags]\n`);

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // Only the lines a fix touches change: the oneOf openai/no-one-of renames keeps its lines as anyOf.
    expect(await readFile(file, "utf8")).toBe(`${spread.replace("oneOf:", "anyOf:")}  note: { type: [string, "null"] }
required: [status, tags, note]
additionalProperties: false
`);
  });

  it("--fix --write keeps the flow collections a YAML file wrapped over lines on those lines, as PyYAML wraps them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    // What yaml.safe_dump(schema, default_flow_style=None, sort_keys=False) writes.
    const head = `type: object
properties:
  category:
    type: string
    enum: [billing, outage, feature-request, account, security, integrations, performance,
      other]
  title: {type: string, description: A short title}
`;
    await writeFile(
      file,
      `${head}  assignee: {type: string}
  due: {type: string, format: date}
required: [category, title]
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The enum past 80 columns stays wrapped where PyYAML wrapped it, rather than going into block style.
    expect(await readFile(file, "utf8")).toBe(`${head}  assignee: {type: [string, "null"]}
  due: {type: [string, "null"], format: date}
required: [category, title, assignee, due]
additionalProperties: false
`);
  });

  it("lints and fixes a YAML file whose description PyYAML wrapped inside a flow mapping", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    // What yaml.safe_dump(schema, default_flow_style=None, sort_keys=False) writes.
    const head = `type: object
properties:
  category:
    type: string
    enum: [billing, outage, other]
`;
    await writeFile(
      file,
      `${head}  assignee: {type: string, description: Who to assign the ticket to. Omit it to leave
      the ticket in the queue.}
required: [category]
`,
    );

    const lint = await cli(["-p", "openai", file]);
    expect(lint.code).toBe(1);
    expect(lint.stdout).toContain('Properties missing from "required": assignee.');

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The mapping the fix lengthens stays in flow style, and the description it holds keeps its
    // lines, the entry moving to a line of its own where PyYAML indents the mapping's lines.
    expect(await readFile(file, "utf8")).toBe(`${head}  assignee: {type: [string, "null"],
    description: Who to assign the ticket to. Omit it to leave
      the ticket in the queue.}
required: [category, assignee]
additionalProperties: false
`);
  });

  it("--fix --write keeps a schema PyYAML wrote as one flow mapping on the lines it wrote", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const head = `{type: object, description: 'A support ticket as the customer filed it, and the state
    it is in now.', properties: {status: {type: string, enum: [open, pending, closed]},
    assignee: {type: string, description: Who to assign it to. Omit to leave it in
        the queue for triage.}, labels: {type: array, items: {type: string, enum: [
          bug, feature, question, duplicate]}}}, required: [status]`;
    await writeFile(file, `${head}}\n`);

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    // Every line no fix touched comes out as it went in, rather than the whole schema in block style.
    expect(await readFile(file, "utf8")).toBe(`${head},\n  additionalProperties: false}\n`);
  });

  it("--fix --write keeps the comment above a YAML file written as one flow collection at the top", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes, under a header.
    const head = `# Generated from ticket.py; edit that, not this file.

{type: object, properties: {status: {type: string, enum: [open, pending, closed]}},
  required: [status]`;
    await writeFile(file, `${head}}\n`);

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    // The header and the empty line below it used to move to the end of the file.
    expect(await readFile(file, "utf8")).toBe(`${head}, additionalProperties: false}\n`);

    // A one-line array of tools keeps it at the top too, on the line the fix lengthens.
    await writeFile(file, "# The tools.\n[{type: function, name: f, parameters: {type: object, properties: {a: {type: string}}}}]\n");
    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(
      '# The tools.\n[{type: function, name: f, parameters: {type: object, properties: {a: {type: [string, "null"]}}, required: [a], additionalProperties: false}}]\n',
    );
  });

  it("--fix --write wraps what a fix lengthened in a schema PyYAML wrote as one flow mapping, within the file's longest line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "customer.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True) writes, keys sorted.
    const text = `{$defs: {addr: {properties: {category: {type: string}}, type: object}}, properties: {
    address: {$ref: '#/$defs/addr'}, name: {type: string}}, required: [name, address],
  type: object}
`;
    await writeFile(file, text);

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    const written = await readFile(file, "utf8");
    // `$defs` used to come out on a first line of 132 columns. The `null` the fix adds is
    // single-quoted, as the file quotes the `$ref` and as PyYAML would write it.
    expect(written).toBe(`{$defs: {addr: {properties: {category: {type: [string, 'null']}}, type: object,
      required: [category], additionalProperties: false}}, properties: {
    address: {$ref: '#/$defs/addr'}, name: {type: string}}, required: [name, address],
  type: object, additionalProperties: false}
`);
    const longest = (lines: string): number => Math.max(...lines.split("\n").map((line) => line.length));
    expect(longest(written)).toBeLessThanOrEqual(longest(text));
  });

  it("--fix --write keeps the quotes PyYAML put around a string holding a '?' in a schema it wrote as one flow mapping", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes. PyYAML ends a
    // plain scalar inside a flow collection at a '?', so `description: Can the agent close it?`
    // there would fail `yaml.safe_load` with "expected ',' or '}', but got '?'".
    await writeFile(
      file,
      `{type: object, description: 'Can the agent close it?', properties: {status: {type: string,
      enum: [open, pending, closed]}, assignee: {type: string, description: Who to
        assign it to. Omit to leave it in the queue for triage.}}, required: [status]}
`,
    );

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`{type: object, description: 'Can the agent close it?', properties: {status: {type: string,
      enum: [open, pending, closed]}, assignee: {type: string, description: Who to
        assign it to. Omit to leave it in the queue for triage.}}, required: [status],
  additionalProperties: false}
`);
  });

  it("--fix --write keeps the single quotes PyYAML put around a $ref, a key, and a description, through a rename", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // What yaml.safe_dump(schema, sort_keys=False) writes: single quotes around every string a
    // plain scalar would not read as, which used to come back double-quoted, so every such line
    // changed in a rewrite that added two lines and renamed one key.
    const text = `type: object
properties:
  'on':
    type: boolean
    description: 'Whether it is on: true or false.'
  home:
    oneOf:
    - $ref: '#/$defs/addr'
    - type: 'null'
required:
- 'on'
- home
$defs:
  addr:
    type: object
    properties:
      street:
        type: string
    required:
    - street
`;
    await writeFile(file, text);

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    // The branches of the oneOf renamed to anyOf keep their quotes there.
    expect(await readFile(file, "utf8")).toBe(
      `${text.replace("oneOf:", "anyOf:")}    additionalProperties: false\nadditionalProperties: false\n`,
    );
  });

  it("--fix --write keeps a JSON document saved as .yaml JSON, changing only the lines a fix touches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // Every key and string used to lose its quotes, so every line of the file changed.
    await writeFile(
      file,
      `{
  "type": "object",
  "properties": {
    "title": { "type": "string" },
    "status": { "oneOf": [{ "const": "open" }, { "const": "closed" }] },
    "link": { "type": "string", "format": "uri" }
  },
  "required": ["title", "status"]
}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The renamed key keeps its quotes, and the keys and strings a fix adds are quoted as the rest.
    const written = await readFile(file, "utf8");
    expect(written).toBe(`{
  "type": "object",
  "properties": {
    "title": { "type": "string" },
    "status": { "anyOf": [{ "const": "open" }, { "const": "closed" }] },
    "link": {
      "type": ["string", "null"],
      "description": "Must be an absolute URI, such as https://example.com/a."
    }
  },
  "required": ["title", "status", "link"],
  "additionalProperties": false
}
`);
    expect(() => JSON.parse(written)).not.toThrow();
  });

  it("--fix --write keeps minified JSON saved as .yaml minified JSON on its one line, where it used to rewrite it in block style", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    await writeFile(file, '{"type":"object","properties":{"title":{"type":"string"},"link":{"type":"string","format":"uri"}},"required":["title"]}\n');

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    const written = await readFile(file, "utf8");
    expect(written).toBe(
      '{"type":"object","properties":{"title":{"type":"string"},"link":{"type":["string","null"],"description":"Must be an absolute URI, such as https://example.com/a."}},"required":["title","link"],"additionalProperties":false}\n',
    );
    expect(`${JSON.stringify(JSON.parse(written))}\n`).toBe(written);

    // The object openai/root-object wraps a root in goes on that line too.
    await writeFile(file, '{"type":"array","items":{"type":"string"}}\n');
    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(
      '{"type":"object","properties":{"result":{"type":"array","items":{"type":"string"}}},"required":["result"],"additionalProperties":false}\n',
    );
  });

  it("--fix --write single-quotes the strings a fix adds to a file PyYAML wrote, as PyYAML would", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "switch.yaml");
    // What yaml.safe_dump(schema, sort_keys=False) writes.
    await writeFile(
      file,
      `type: object
properties:
  'on':
    type: boolean
  home:
    $ref: '#/$defs/addr'
required:
- home
$defs:
  addr:
    type: object
    properties:
      street:
        type: string
    required:
    - street
    additionalProperties: false
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // What yaml.safe_dump(fixed, sort_keys=False) writes for the fixed schema, line for line: the
    // `null` and the `on` the fix adds used to come out double-quoted.
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  'on':
    type:
    - boolean
    - 'null'
  home:
    $ref: '#/$defs/addr'
required:
- home
- 'on'
$defs:
  addr:
    type: object
    properties:
      street:
        type: string
    required:
    - street
    additionalProperties: false
additionalProperties: false
`);
  });

  it("--fix --write wraps a plain description a dropped format adds a comma to in single quotes, where the file single-quotes its strings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "bookmark.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    await writeFile(
      file,
      `{type: object, properties: {title: {type: string, description: 'Title: as the user
        would read it in a list of saved links.'}, url: {type: string, format: uri,
      description: The address of the page the user wants to keep as it appears in
        the address bar of the browser.}}, required: [title, url], additionalProperties: false}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The sentence the dropped format adds holds a comma, which would end a plain scalar inside a
    // flow collection, so the description is quoted, as the file quotes the title's.
    expect(await readFile(file, "utf8")).toBe(`{type: object, properties: {title: {type: string, description: 'Title: as the user
        would read it in a list of saved links.'}, url: {type: string, description: 'The
        address of the page the user wants to keep as it appears in the address
        bar of the browser. Must be an absolute URI, such as
        https://example.com/a.'}}, required: [title, url], additionalProperties: false}
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write keeps a root openai/root-object wraps in flow style where PyYAML wrote the schema as one flow mapping", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tickets.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const text = `{type: array, description: 'The tickets found in the thread, oldest first.', items: {
    type: object, properties: {title: {type: string, description: 'A one-line summary
          of the ticket, written for the queue.'}, status: {type: string, enum: [
          open, pending, closed]}, tags: {type: array, items: {type: string}, maxItems: 5}},
    required: [title, status]}}
`;
    await writeFile(file, text);

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The wrap moves every entry two levels deeper, so no line of the file stays as it was: the
    // wrapper and what it holds are wrapped afresh, within the file's longest line, each nested
    // collection's lines two columns further in than those of the one around it, as PyYAML
    // indents them, rather than the whole schema going into block style. The description the
    // file wrapped is wrapped afresh too, in its quotes, two columns further in than `title`, and
    // the `null` the fix adds is single-quoted, as the file quotes those descriptions.
    const written = await readFile(file, "utf8");
    expect(written).toBe(`{type: object, properties: {result: {type: array,
      description: 'The tickets found in the thread, oldest first.', items: {
        type: object, properties: {title: {type: string, description: 'A one-line
              summary of the ticket, written for the queue.'},
          status: {type: string, enum: [open, pending, closed]},
          tags: {type: [array, 'null'], items: {type: string}, maxItems: 5}},
        required: [title, status, tags], additionalProperties: false}}},
  required: [result], additionalProperties: false}
`);
    const longest = (lines: string): number => Math.max(...lines.split("\n").map((line) => line.length));
    expect(longest(written)).toBeLessThanOrEqual(longest(text));
  });

  it("--fix --write keeps the flow collection around a root openai/root-object wraps in flow style too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    // What yaml.safe_dump(tool, default_flow_style=True, sort_keys=False) writes for a Responses
    // function tool. The lines of the tool that hold none of its parameters stay as they were, and
    // the description it wrapped fills its new line, as PyYAML, which breaks a line once it passes
    // 80 columns, would wrap it there too.
    await writeFile(
      file,
      `{type: function, name: find_tickets, description: Find the tickets a thread mentions.,
  parameters: {type: array, description: 'The tickets found in the thread, oldest
      first.', items: {type: object, properties: {title: {type: string}, status: {
          type: string, enum: [open, pending, closed]}}, required: [title, status]}}}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`{type: function, name: find_tickets, description: Find the tickets a thread mentions.,
  parameters: {type: object, properties: {result: {type: array, description: 'The
          tickets found in the thread, oldest first.', items: {type: object,
          properties: {title: {type: string},
            status: {type: string, enum: [open, pending, closed]}},
          required: [title, status], additionalProperties: false}}},
    required: [result], additionalProperties: false}}
`);
  });

  it("--fix --write keeps a wrapped flow mapping that openai/root-object wraps under a block key in flow style", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: function
name: list_labels
parameters: {type: array, description: Every label the triage bot proposes, items: {
    type: string, enum: [bug, feature, question]}}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: function
name: list_labels
parameters: {type: object, properties: {result: {type: array,
      description: Every label the triage bot proposes,
      items: {type: string, enum: [bug, feature, question]}}}, required: [result],
  additionalProperties: false}
`);
  });

  it("--fix --write wraps a description inside a root openai/root-object wraps at its words, within the file's longest line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tickets.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const text = `{type: array, description: The tickets a thread mentions., items: {type: object, properties: {
      summary: {type: string, description: 'What the customer asked for, in one sentence,
          and what is still open on the ticket after the last reply.'}, status: {
        type: string, enum: [open, pending, closed]}}, required: [summary, status]}}
`;
    await writeFile(file, text);

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // On one line, the description carried its line to 133 columns. Its words now fill each line
    // up to the file's longest, in the file's quotes, two columns further in than the lines of
    // `summary`, where PyYAML puts them too.
    const written = await readFile(file, "utf8");
    expect(written).toBe(`{type: object, properties: {result: {type: array, description: The tickets a thread mentions.,
      items: {type: object, properties: {summary: {type: string, description: 'What the
              customer asked for, in one sentence, and what is still open on the ticket after
              the last reply.'}, status: {type: string, enum: [open, pending, closed]}},
        required: [summary, status], additionalProperties: false}}}, required: [result],
  additionalProperties: false}
`);
    const longest = (lines: string): number => Math.max(...lines.split("\n").map((line) => line.length));
    expect(longest(written)).toBe(longest(text));
  });

  it("--fix --write wraps a plain description that a dropped format adds a comma to at its words, double-quoted, where the file wrapped it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "bookmark.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    await writeFile(
      file,
      `{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      format: uri, description: The address of the page the user wants to keep as
        it appears in the address bar of the browser.}}, required: [title, url], additionalProperties: false}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // The sentence the dropped format adds holds a comma, which would end a plain scalar inside a
    // flow collection. On one line, double-quoted, the description carried its line to 175
    // columns; its words now fill each line up to column 81, where the file's line of it ended.
    expect(await readFile(file, "utf8")).toBe(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      description: "The address of the page the user wants to keep as it appears
        in the address bar of the browser. Must be an absolute URI, such as
        https://example.com/a."}}, required: [title, url], additionalProperties: false}
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write wraps a description the file kept on one line at its words, once a dropped format carries it past the file's longest line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "bookmark.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const text = `{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      format: uri, description: The address of the page to keep.}}, required: [title,
    url], additionalProperties: false}
`;
    await writeFile(file, text);

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    // On one line, the description carried its line to 112 columns, past the file's 85.
    const written = await readFile(file, "utf8");
    expect(written).toBe(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      description: "The address of the page to keep. Must be an absolute URI, such as
        https://example.com/a."}}, required: [title,
    url], additionalProperties: false}
`);
    const longest = (lines: string): number => Math.max(...lines.split("\n").map((line) => line.length));
    expect(longest(written)).toBe(longest(text));
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write keeps the brackets of a root openai/root-object wraps on lines of their own where the file put them there", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "labels.yaml");
    await writeFile(
      file,
      `{
  type: array, items: {type: object, properties: {name: {type: string}}, required: [name],
    additionalProperties: false}, description: Every label the bot proposes
}
`,
    );

    expect((await cli(["--fix", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`{
  type: object, properties: {result: {type: array, items: {type: object,
        properties: {name: {type: string}}, required: [name], additionalProperties: false},
      description: Every label the bot proposes}}, required: [result],
  additionalProperties: false
}
`);
  });

  it("--fix --write keeps the empty lines that keep two tool definitions apart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tools.yaml");
    await writeFile(
      file,
      `# Two tools.

- name: search
  input_schema:
    type: object
    properties:
      query: {type: string}

      limit:
        type: integer
        maximum: 50

- name: fetch
  input_schema:
    type: object
    properties: {}
`,
    );

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`# Two tools.

- name: search
  input_schema:
    type: object
    properties:
      query: {type: string}

      limit:
        type: integer
        description: Must be at most 50.
    additionalProperties: false

- name: fetch
  input_schema:
    type: object
    properties: {}
    additionalProperties: false
`);
  });

  it("--fix --write keeps a folded description wrapped where the file wrapped it, through a fix that adds to it and one that renames its entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tools.yaml");
    await writeFile(
      file,
      `type: object
properties:
  limit:
    type: integer
    description: >
      How many tickets to return, counted
      from the most recent one.
    maximum: 50
  status:
    oneOf:
      - const: open
        description: >-
          A ticket nobody has answered
          yet.
      - const: closed
required: [limit, status]
additionalProperties: false
`,
    );

    expect((await cli(["--fix", "-p", "anthropic", "-p", "openai", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  limit:
    type: integer
    description: >-
      How many tickets to return, counted
      from the most recent one. Must be
      at most 50.
  status:
    anyOf:
      - const: open
        description: >-
          A ticket nobody has answered
          yet.
      - const: closed
required: [limit, status]
additionalProperties: false
`);
  });

  it("--fix --write keeps a plain description the file continues over lines wrapped where the file wrapped it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  query:
    type: string
    description: Words to look for in the title and the body, which
      the server matches case-insensitively.
  limit:
    type: integer
    description: How many tickets to return, counted from the
      most recent one.
    maximum: 50
required: [query, limit]
additionalProperties: false
`,
    );

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  query:
    type: string
    description: Words to look for in the title and the body, which
      the server matches case-insensitively.
  limit:
    type: integer
    description: How many tickets to return, counted from the
      most recent one. Must be at most 50.
required: [query, limit]
additionalProperties: false
`);
  });

  it("--fix --write keeps a quoted description the file continues over lines wrapped where the file wrapped it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  query:
    type: string
    description: "Words to look for in the title and the body: the
      server matches them case-insensitively."
  limit:
    type: integer
    description: 'How many tickets to return, counted from the
      most recent one.'
    maximum: 50
required: [query, limit]
additionalProperties: false
`,
    );

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  query:
    type: string
    description: "Words to look for in the title and the body: the
      server matches them case-insensitively."
  limit:
    type: integer
    description: 'How many tickets to return, counted from the
      most recent one. Must be at most 50.'
required: [query, limit]
additionalProperties: false
`);
  });

  it("--fix --write puts a fix's sentence before a closing quote the file put on a line of its own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  code:
    type: string
    description: "The ticket's code, as the printer stamps
      it on the label of each parcel.
      "
    maxLength: 8
  limit:
    type: integer
    description: 'How many tickets to return, counted from the
      most recent one.
      '
    minimum: 1
required: [code, limit]
additionalProperties: false
`,
    );

    expect((await cli(["--fix", "-p", "anthropic", "--write", file])).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  code:
    type: string
    description: "The ticket's code, as the printer stamps
      it on the label of each parcel. Must be at most 8
      characters long."
  limit:
    type: integer
    description: 'How many tickets to return, counted from the
      most recent one. Must be at least 1.'
required: [code, limit]
additionalProperties: false
`);
  });

  it("--fix --write refuses to drop a comment on an entry the rewrite removes, and leaves a file it would not change alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const loose = join(dir, "loose.yaml");
    const fitting = join(dir, "fitting.yaml");
    const looseText = "# Kept by hand.\ntype: object\nproperties:\n  tags:\n    type: array\n    # Repeats are fine.\n    uniqueItems: false\n";
    const fittingText = "# Already fits.\ntype: object\nproperties: {}\nrequired: []\nadditionalProperties: false\n";
    await writeFile(loose, looseText);
    await writeFile(fitting, fittingText);

    const { code, stderr } = await cli(["--fix", "-p", "anthropic", "--write", fitting, loose]);
    expect(code).toBe(2);
    expect(stderr).toContain(
      `--write cannot rewrite ${loose} in place: line 6 holds a comment on an entry the rewrite removes or moves, which it would drop.`,
    );
    expect(await readFile(loose, "utf8")).toBe(looseText);

    const alone = await cli(["--fix", "-p", "anthropic", "--write", fitting]);
    expect(alone.code).toBe(0);
    expect(await readFile(fitting, "utf8")).toBe(fittingText);
  });

  it("--fix --write carries a comment on a keyword it folds into description over to the description", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  code:
    type: string
    # Codes are short.
    maxLength: 8 # the printer's limit
  site:
    type: string
    description: Where it was reported.
    format: uri-reference # a link to the page
  count:
    type: integer
    minimum: 1 # at least one
required: [code, site, count]
additionalProperties: false
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "anthropic", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  code:
    type: string
    # Codes are short.
    description: Must be at most 8 characters long. # the printer's limit
  site:
    type: string
    description: Where it was reported. Must be a URI, absolute or relative. # a link to the page
  count:
    type: integer
    description: Must be at least 1. # at least one
required: [code, site, count]
additionalProperties: false
`);
  });

  it("--fix --write keeps a description the file wrapped over lines wrapped when a comment follows its last line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tools.yaml");
    await writeFile(
      file,
      `- name: search
  input_schema:
    type: object
    properties:
      query:
        type: string
        description: Words to look for in the title and the body, which
          the server matches case-insensitively.
        maxLength: 200 # the index's limit
      sort:
        anyOf:
        - description: "The field to sort by, which the server
            reads case-insensitively." # from the API docs
          type: string
          minLength: 1
        - type: "null"
    required: [query, sort]
    additionalProperties: false
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "anthropic", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(await readFile(file, "utf8")).toBe(`- name: search
  input_schema:
    type: object
    properties:
      query:
        type: string
        description: Words to look for in the title and the body, which
          the server matches case-insensitively. Must be at most 200
          characters long. # the index's limit
      sort:
        anyOf:
        - description: "The field to sort by, which the server
            reads case-insensitively. Must be at least 1
            character long." # from the API docs
          type: string
        - type: "null"
    required: [query, sort]
    additionalProperties: false
`);
  });

  it.each(["openai", "anthropic"])("--fix -p %s --write carries a comment on a oneOf over to the anyOf it is renamed to", async (provider) => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      "type: object\nproperties:\n  status:\n    # One of two.\n    oneOf: # exclusive\n    # The ticket is still open.\n    - const: open\n    - const: closed\nrequired: [status]\n",
    );

    const { code, stderr } = await cli(["--fix", "-p", provider, "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  status:
    # One of two.
    anyOf: # exclusive
    # The ticket is still open.
    - const: open
    - const: closed
required: [status]
additionalProperties: false
`);
  });

  it("--fix --write keeps the comments inside a flow collection Prettier spread one entry to a line on the lines of their entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      `type: object
properties:
  status:
    oneOf:
      [
        # what the help desk shows
        {
          type: string,
          format: uri, # a link to the ticket
          description: "The status of the ticket.",
        },
        # no status yet
        { type: "null" },
      ]
required: [status]
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    // Each comment follows its entry through the rename of oneOf and the format folded into description.
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  status:
    anyOf:
      [
        # what the help desk shows
        {
          type: string,
          description: "The status of the ticket. Must be an absolute URI, such as https://example.com/a.", # a link to the ticket
        },
        # no status yet
        { type: "null" },
      ]
required: [status]
additionalProperties: false
`);
  });

  it("--fix --write keeps the comments inside flow collections PyYAML wrapped over lines on the lines of their entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // What yaml.safe_dump(schema, default_flow_style=None) writes, with comments added by hand.
    await writeFile(
      file,
      `type: object
properties:
  category:
    type: string
    enum: [billing, outage, feature-request, # the common ones
      # the rest, rarely picked
      account, security, integrations, performance, other]
  address: {$ref: '#/$defs/addr', # where it ships
    description: Shipping address}
  status:
    anyOf: [{type: string}, # free text
      {type: integer}] # a code
required: [category, # always asked for
  status]
$defs:
  addr: {type: object, properties: {street: {type: string}, # one line
      city: {type: string}}, required: [street, city]}
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    // Each comment stays on the line of its entry, the one on the $ref inside the anyOf it is wrapped in.
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  category:
    type: string
    enum: [billing, outage, feature-request, # the common ones
      # the rest, rarely picked
      account, security, integrations, performance, other]
  address: {anyOf: [{$ref: '#/$defs/addr'}, # where it ships
      {type: 'null'}],
    description: Shipping address}
  status:
    anyOf: [{type: string}, # free text
      {type: integer}] # a code
required: [category, # always asked for
  status, address]
$defs:
  addr: {type: object, properties: {street: {type: string}, # one line
      city: {type: string}}, required: [street, city],
    additionalProperties: false}
additionalProperties: false
`);
  });

  it("--fix --write keeps a comment after an opening bracket PyYAML left at the end of a line after that bracket, where it went to the end of the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes, with a comment added by hand.
    await writeFile(
      file,
      `{type: object, properties: {category: {type: string, enum: [billing, outage, account]},
    summary: {type: string, maxLength: 120}, customer_ref: {type: string}}, required: [ # asked on every ticket
    category, summary]}
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    // The longer customer_ref pushes required onto a line of its own, and its bracket still ends that line.
    expect(await readFile(file, "utf8")).toBe(`{type: object, properties: {category: {type: string, enum: [billing, outage, account]},
    summary: {type: string, maxLength: 120}, customer_ref: {type: [string, "null"]}},
  required: [ # asked on every ticket
    category, summary, customer_ref], additionalProperties: false}
`);
  });

  it("--fix --write puts a comment after the opening bracket of a collection a fix replaces with false after the entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    await writeFile(
      file,
      `{type: object, properties: {category: {type: string, enum: [billing, outage, account]},
    summary: {type: string, maxLength: 120}}, required: [category, summary], additionalProperties: { # any extra
    type: string}}
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    // No bracket is left to put the comment after, so it goes after the false that replaced it.
    expect(await readFile(file, "utf8")).toBe(`{type: object, properties: {category: {type: string, enum: [billing, outage, account]},
    summary: {type: string, maxLength: 120}}, required: [category, summary],
  additionalProperties: false} # any extra
`);

    // The same with the bracket below its key, in a block document, written elsewhere.
    const below = join(dir, "tool.yaml");
    const out = join(dir, "tool.fixed.yaml");
    await writeFile(below, "type: object\nproperties:\n  name: {type: string}\nrequired: [name]\nadditionalProperties:\n  { # any extra\n    type: string}\n");
    const moved = await cli(["--fix", "-p", "anthropic", below, "--out", out]);
    expect(moved.code).toBe(0);
    expect(moved.stderr).not.toContain("comment");
    expect(await readFile(out, "utf8")).toBe(
      "type: object\nproperties:\n  name: {type: string}\nrequired: [name]\nadditionalProperties: false # any extra\n",
    );
  });

  it("--fix --write raises a comment after a replaced collection above its line where the entry around it ends there with a comment of its own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    await writeFile(
      file,
      `{type: object, properties: {labels: {type: object, properties: {name: {type: string}}, required: [name], additionalProperties: { # any extra
        type: string}}, # set by support
    summary: {type: string}}, required: [labels, summary], additionalProperties: false}
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    // One line holds one comment: the one after labels stays on it, and the one after the false goes above it.
    expect(await readFile(file, "utf8")).toBe(`{type: object, properties: {labels: {type: object, properties: {name: {type: string}}, required: [name],
      # any extra
      additionalProperties: false}, # set by support
    summary: {type: string}}, required: [labels, summary], additionalProperties: false}
`);

    // The same below its key in a block document.
    const below = join(dir, "tool.yaml");
    await writeFile(
      below,
      `type: object
properties:
  {labels: {type: object, additionalProperties: { # any extra
      type: string}}, # set by support
    summary: {type: string}}
required: [labels, summary]
additionalProperties: false
`,
    );
    const moved = await cli(["--fix", "-p", "anthropic", "--write", below]);
    expect(moved.code).toBe(0);
    expect(moved.stderr).not.toContain("comment");
    expect(await readFile(below, "utf8")).toBe(`type: object
properties:
  {labels: {type: object,
      # any extra
      additionalProperties: false}, # set by support
    summary: {type: string}}
required: [labels, summary]
additionalProperties: false
`);
  });

  it("--fix --write raises a comment a fold moves onto the line an outer entry ends on with a comment of its own above that line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "code.yaml");
    await writeFile(
      file,
      `{type: object, properties: {code: {type: object, properties: {name: {type: string, minLength: 2, # two at least
          maxLength: 5}}, # set by support
      required: [name], additionalProperties: false}}, required: [code], additionalProperties: false}
`,
    );

    // The fold puts the lengths into the description, which the comment on minLength follows.
    const { code, stderr } = await cli(["--fix", "-p", "anthropic", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(await readFile(file, "utf8")).toBe(`{type: object, properties: {code: {type: object, properties: {name: {type: string,
          # two at least
          description: Must be at least 2 characters long. Must be at most 5 characters long.}}, # set by support
      required: [name], additionalProperties: false}}, required: [code], additionalProperties: false}
`);
  });

  it("--fix --write refuses to drop a comment after the opening bracket of an allOf the rewrite merges away", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "ticket.yaml");
    const text = `{type: object, properties: {user: {description: The user who filed it, allOf: [ # shared
        {type: object, properties: {name: {type: string}}, required: [name], additionalProperties: false}]}},
  required: [user], additionalProperties: false}
`;
    await writeFile(file, text);

    // The comment belongs to the allOf, which the merge removes, as a comment on any other entry it removes does.
    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(2);
    expect(stderr).toContain(`--write cannot rewrite ${file} in place: line 1 holds a comment on an entry the rewrite removes or moves, which it would drop.`);
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("--fix --write carries a comment on a const over to the enum it is written as, and types a bare enum", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(
      file,
      "type: object\nproperties:\n  version:\n    type: string\n    # Bumped by hand.\n    const: v2 # the only one\n  kind:\n    const: note\n  status:\n    enum: [open, closed] # lowercase\n  pinned: # always sent\n    const: true\nrequired: [pinned]\nadditionalProperties: false\n",
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(stderr).toContain(
      'Add version, kind, status to "required", and "null" to the type of version, kind, status, and to the enum of version, kind, status, writing the "const" of version, kind as an "enum" and typing kind, status by their values.',
    );
    // "pinned" is required already, so its const and the comment on it stay as they were.
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  version:
    type: [string, "null"]
    # Bumped by hand.
    enum: [v2, null] # the only one
  kind:
    type: [string, "null"]
    enum: [note, null]
  status:
    type: [string, "null"]
    enum: [open, closed, null] # lowercase
  pinned: # always sent
    const: true
required: [pinned, version, kind, status]
additionalProperties: false
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write carries the comments and quotes of a $ref over to the anyOf it is wrapped in, where the $ref stood", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "order.yaml");
    // The file prefers double quotes, and single-quotes its $refs as PyYAML does.
    await writeFile(
      file,
      `type: object
properties:
  name: {type: string, description: "Full name: given, then family"}
  ship_to:
    # Where the parcel goes.
    $ref: '#/$defs/addr' # left out for a pickup
    description: "Shipping address: street, city"
  bill_to:
    description: "Billing address: street, city"

    $ref: '#/$defs/addr'
  return_to: {$ref: '#/$defs/addr'} # rarely set
required: [name]
additionalProperties: false
$defs:
  addr: {type: object, properties: {city: {type: string}}, required: [city], additionalProperties: false, description: "Postal address: one line"}
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    // Only the lines of each $ref change: its comments and its quotes go with it into the first
    // branch, and the empty line above one still keeps the anyOf apart from the entry above it.
    expect(await readFile(file, "utf8")).toBe(`type: object
properties:
  name: {type: string, description: "Full name: given, then family"}
  ship_to:
    anyOf:
      # Where the parcel goes.
      - $ref: '#/$defs/addr' # left out for a pickup
      - type: "null"
    description: "Shipping address: street, city"
  bill_to:
    description: "Billing address: street, city"

    anyOf:
      - $ref: '#/$defs/addr'
      - type: "null"
  return_to: {anyOf: [{$ref: '#/$defs/addr'}, {type: "null"}]} # rarely set
required: [name, ship_to, bill_to, return_to]
additionalProperties: false
$defs:
  addr: {type: object, properties: {city: {type: string}}, required: [city], additionalProperties: false, description: "Postal address: one line"}
`);
    expect((await cli(["-p", "openai", file])).code).toBe(0);
  });

  it("--fix --write carries the comments of a root it wraps into the wrapper, and keeps those of what stays at the root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "list.yaml");
    await writeFile(
      file,
      `# A list of tags.
$schema: https://json-schema.org/draft/2020-12/schema
type: array # not an object
items:
  # Each one a tag.
  $ref: "#/$defs/tag"
$defs:
  tag: {type: string} # lower case
`,
    );

    const { code, stderr } = await cli(["--fix", "-p", "openai", "--write", file]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(await readFile(file, "utf8")).toBe(`# A list of tags.
$schema: https://json-schema.org/draft/2020-12/schema
type: object
properties:
  result:
    type: array # not an object
    items:
      # Each one a tag.
      $ref: "#/$defs/tag"
required: [result]
additionalProperties: false
$defs:
  tag: {type: string} # lower case
`);
  });

  it("--fix --out writes YAML to a .yaml file, with the comments of the file it read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const out = join(dir, "tools.fixed.yaml");

    const { code, stderr } = await cli(["--fix", example("agent-tools.yaml"), "--out", out]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("comment");
    expect(stderr).not.toContain("rewritten as JSON");
    const written = await readFile(out, "utf8");
    expect(written).toMatch(/^# The tools the support agent is given, kept in YAML so the descriptions stay readable and\n# reviewable\./);
    expect(written).toContain(
      "    Call it once per issue, after the customer has confirmed the summary.\n  # Generated from the Pydantic model, so edit the model and not this.\n  input_schema:\n",
    );
    expect((await cli([out])).code).toBe(0);

    // A JSON file sent to a .yaml one is written as YAML too.
    const fromJson = join(dir, "ticket.yaml");
    expect((await cli(["--fix", "-p", "openai", example("ticket.json"), "--out", fromJson])).code).toBe(0);
    expect(await readFile(fromJson, "utf8")).toMatch(/^\$schema: https:\/\/json-schema\.org\/draft\/2020-12\/schema\ntitle: SupportTicket\n/);
  });

  it("--fix --out names the comments it could not carry over", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    const out = join(dir, "tool.fixed.yaml");
    await writeFile(file, "type: object\nproperties:\n  tags:\n    type: array\n    uniqueItems: false # repeats are fine\n");

    const { code, stderr } = await cli(["--fix", "-p", "anthropic", file, "--out", out]);
    expect(code).toBe(0);
    expect(stderr).toContain(`tool.yaml: line 5 holds a comment on an entry the rewrite removes or moves, which ${out} does not carry over.`);
    expect(await readFile(out, "utf8")).not.toContain("#");
  });

  it("names the line of a YAML file it cannot read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.yaml");
    await writeFile(file, "type: object\nproperties: &shared\n  title: { type: string }\n");

    const { code, stderr } = await cli([file]);
    expect(code).toBe(2);
    expect(stderr).toContain("is not YAML schemafit can read: line 2: an anchor");
  });

  it("reads the format off the file name, and reports what neither parser could read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
    const file = join(dir, "tool.json");
    await writeFile(file, "type: object\n");

    const { code, stderr } = await cli([file]);
    expect(code).toBe(2);
    expect(stderr).toContain("is not valid JSON");

    const broken = await cli(["-"], "type: object\n  oops: 1\n");
    expect(broken.code).toBe(2);
    expect(broken.stderr).toContain("<stdin> is neither valid JSON nor YAML schemafit can read: line 2:");
  });

  it.each([
    [["--fix", "-p", "openai"], "exactly one file"],
    [["--fix", "-p", "openai", "a.json", "b.json"], "exactly one file"],
    [["--fix", "-p", "openai", "rules"], "rules subcommand"],
    [["--out", "x.json", "a.json"], "--out only applies"],
    [["--prune-unused-defs", "a.json"], "--prune-unused-defs only applies"],
    [["--write", "a.json"], "--write only applies"],
    [["--fix", "--write", "--out", "x.json", "a.json"], "cannot be combined"],
    [["--fix", "--write", "-"], "cannot rewrite stdin"],
    [["--fix", "--write"], "at least one file"],
  ])("exits 2 on bad --fix usage: %j", async (args, message) => {
    const { code, stderr } = await cli(args);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
  });

  it("marks the fixable rules in the rule list", async () => {
    const { stdout } = await cli(["rules", "-p", "openai"]);
    expect(stdout).toMatch(/openai\/additional-properties-false.*\[--fix\]/);
    expect(stdout).not.toMatch(/openai\/nesting-depth.*\[--fix\]/);
  });

  it("prints help and version", async () => {
    expect((await cli(["--help"])).stdout).toContain("Usage");
    expect((await cli(["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+/);
    expect((await cli([])).code).toBe(2);
  });
  describe("--openapi", () => {
    const tag = {
      type: "object",
      properties: { name: { type: "string", minLength: 1 } },
      required: ["name"],
      additionalProperties: false,
    };
    const pet = {
      type: "object",
      properties: { tag: { $ref: "#/components/schemas/Tag" } },
      required: ["tag"],
      additionalProperties: false,
    };

    async function openApiFile(schemas: Record<string, unknown>, name = "openapi.json"): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, name);
      await writeFile(file, JSON.stringify({ openapi: "3.1.1", info: { title: "Pets", version: "1" }, components: { schemas } }));
      return file;
    }

    it("reports every component under its name", async () => {
      const file = await openApiFile({ Tag: tag, Pet: pet });
      const { code, stdout } = await cli(["--openapi", "-p", "anthropic", file]);
      expect(code).toBe(1);
      expect(stdout).toContain(`${file}#/components/schemas/Tag  Tag  (OpenAPI component)`);
      expect(stdout).toContain(
        `${file}#/components/schemas/Pet  Pet  (OpenAPI component, with the components it references under $defs)`,
      );
    });

    it("reports a finding in a shared component once", async () => {
      const file = await openApiFile({ Tag: tag, Pet: pet });
      const { stdout } = await cli(["--openapi", "-p", "anthropic", file]);
      expect(stdout.match(/anthropic\/no-string-length/g)).toHaveLength(1);
      expect(stdout).not.toContain("#/$defs/Tag");
    });

    it("prints one entry per component in JSON", async () => {
      const file = await openApiFile({ Tag: tag, Pet: pet });
      const { stdout } = await cli(["--openapi", "-p", "anthropic", "-f", "json", file]);
      const { files } = JSON.parse(stdout) as { files: Array<{ name: string; pointer: string; findings: unknown[] }> };
      expect(files.map(({ name, pointer, findings }) => [name, pointer, findings.length])).toEqual([
        ["Tag", "/components/schemas/Tag", 1],
        ["Pet", "/components/schemas/Pet", 0],
      ]);
    });

    it("reads an OpenAPI document written in YAML", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.yaml");
      await writeFile(
        file,
        [
          "openapi: 3.1.1",
          "components:",
          "  schemas:",
          "    Tag:",
          "      type: object",
          "      properties:",
          "        name: { type: string }",
          "      required: [name]",
          "      additionalProperties: false",
          "",
        ].join("\n"),
      );
      const { code, stdout } = await cli(["--openapi", file]);
      expect(code).toBe(0);
      expect(stdout).toContain(`${file}#/components/schemas/Tag  Tag`);
    });

    it("names a document that declares no schema components", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.json");
      await writeFile(file, JSON.stringify({ openapi: "3.1.1", paths: {} }));
      const { code, stderr } = await cli(["--openapi", file]);
      expect(code).toBe(2);
      expect(stderr).toContain("declares no schema under components.schemas");
    });

    it("reports the schemas declared inline under paths, named for where they are used", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.json");
      const tagRef = "#/components/schemas/Tag";
      const body = {
        type: "object",
        properties: { tag: { $ref: tagRef }, note: { type: "string", maxLength: 80 } },
        required: ["tag", "note"],
        additionalProperties: false,
      };
      await writeFile(
        file,
        JSON.stringify({
          openapi: "3.1.1",
          paths: {
            "/pets": {
              post: {
                requestBody: { content: { "application/json": { schema: body } } },
                responses: {
                  "200": { description: "OK", content: { "application/json": { schema: { $ref: tagRef } } } },
                },
              },
            },
          },
          components: { schemas: { Tag: tag } },
        }),
      );
      const { code, stdout } = await cli(["--openapi", "-p", "anthropic", file]);
      expect(code).toBe(1);
      expect(stdout).toContain(
        `${file}#/paths/~1pets/post/requestBody/content/application~1json/schema  ` +
          "POST /pets request body, application/json  (OpenAPI request body, with the components it references under $defs)",
      );
      expect(stdout).not.toContain("200 response");
      // The shared Tag's finding is reported on Tag alone; the body's own one on the body.
      expect(stdout.match(/anthropic\/no-string-length/g)).toHaveLength(2);
      expect(stdout).not.toContain("#/$defs/Tag");
    });

    it("reads a document that declares schemas only under paths", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.json");
      const schema = { type: "string", maxLength: 10 };
      await writeFile(
        file,
        JSON.stringify({
          openapi: "3.1.1",
          paths: { "/pets": { get: { responses: { "200": { content: { "text/plain": { schema } } } } } } },
        }),
      );
      const lintRun = await cli(["--openapi", "-p", "anthropic", file]);
      expect(lintRun.code).toBe(1);
      expect(lintRun.stdout).toContain("GET /pets 200 response, text/plain");
      const fixRun = await cli(["--openapi", "--fix", "-p", "anthropic", file]);
      expect(fixRun.code).toBe(0);
      const { paths } = JSON.parse(fixRun.stdout) as { paths: Record<string, Record<string, unknown>> };
      expect(paths["/pets"]?.get).toEqual({
        responses: {
          "200": {
            content: { "text/plain": { schema: { type: "string", description: "Must be at most 10 characters long." } } },
          },
        },
      });
      expect(fixRun.stderr).toContain("GET /pets 200 response, text/plain  (OpenAPI response)");
    });

    it("reads the schemas of webhooks, callbacks, and the request bodies and responses kept under components", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.json");
      const text = { content: { "text/plain": { schema: { type: "string", maxLength: 10 } } } };
      await writeFile(
        file,
        JSON.stringify({
          openapi: "3.1.1",
          webhooks: { newPet: { post: { requestBody: text } } },
          components: {
            responses: { NotFound: { description: "Not found", ...text } },
            callbacks: { Done: { "{$request.body#/url}": { post: { requestBody: text } } } },
          },
        }),
      );
      const lintRun = await cli(["--openapi", "-p", "anthropic", file]);
      expect(lintRun.code).toBe(1);
      expect(lintRun.stdout).toContain(
        `${file}#/webhooks/newPet/post/requestBody/content/text~1plain/schema  ` +
          "POST webhook newPet request body, text/plain  (OpenAPI request body)",
      );
      expect(lintRun.stdout).toContain(
        `${file}#/components/responses/NotFound/content/text~1plain/schema  NotFound response, text/plain  (OpenAPI response)`,
      );
      expect(lintRun.stdout).toContain("callback Done, POST {$request.body#/url} request body, text/plain");
      expect(lintRun.stdout.match(/anthropic\/no-string-length/g)).toHaveLength(3);

      const fixRun = await cli(["--openapi", "--fix", "-p", "anthropic", file]);
      expect(fixRun.code).toBe(0);
      const fixed = JSON.parse(fixRun.stdout) as {
        webhooks: { newPet: { post: { requestBody: unknown } } };
        components: { responses: { NotFound: unknown }; callbacks: { Done: Record<string, { post: { requestBody: unknown } }> } };
      };
      const described = { content: { "text/plain": { schema: { type: "string", description: "Must be at most 10 characters long." } } } };
      expect(fixed.webhooks.newPet.post.requestBody).toEqual(described);
      expect(fixed.components.responses.NotFound).toEqual({ description: "Not found", ...described });
      expect(fixed.components.callbacks.Done["{$request.body#/url}"]?.post.requestBody).toEqual(described);
    });

    it("reads the query and additional operations and the media types under components of an OpenAPI 3.2 document", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.json");
      const media = { schema: { type: "string", maxLength: 10 } };
      const text = { content: { "text/plain": media } };
      const referenced = { content: { "text/plain": { $ref: "#/components/mediaTypes/Note" } } };
      await writeFile(
        file,
        JSON.stringify({
          openapi: "3.2.0",
          paths: { "/notes": { query: { requestBody: text }, additionalOperations: { COPY: { requestBody: referenced } } } },
          components: { mediaTypes: { Note: media } },
        }),
      );
      const lintRun = await cli(["--openapi", "-p", "anthropic", file]);
      expect(lintRun.code).toBe(1);
      expect(lintRun.stdout).toContain(
        `${file}#/paths/~1notes/query/requestBody/content/text~1plain/schema  QUERY /notes request body, text/plain  (OpenAPI request body)`,
      );
      expect(lintRun.stdout).toContain(`${file}#/components/mediaTypes/Note/schema  Note media type  (OpenAPI media type)`);
      // The COPY body is a reference to Note, which is reported once, on Note.
      expect(lintRun.stdout).not.toContain("COPY");
      expect(lintRun.stdout.match(/anthropic\/no-string-length/g)).toHaveLength(2);

      const fixRun = await cli(["--openapi", "--fix", "-p", "anthropic", file]);
      expect(fixRun.code).toBe(0);
      const fixed = JSON.parse(fixRun.stdout) as {
        paths: { "/notes": { query: unknown; additionalOperations: unknown } };
        components: { mediaTypes: unknown };
      };
      const described = { schema: { type: "string", description: "Must be at most 10 characters long." } };
      expect(fixed.paths["/notes"].query).toEqual({ requestBody: { content: { "text/plain": described } } });
      expect(fixed.paths["/notes"].additionalOperations).toEqual({ COPY: { requestBody: referenced } });
      expect(fixed.components.mediaTypes).toEqual({ Note: described });
    });

    it("rewrites the schemas declared under paths of a YAML document in place, its comments and nullable kept", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.yaml");
      await writeFile(
        file,
        [
          "openapi: 3.0.3",
          "paths:",
          "  /pets:",
          "    post:",
          "      summary: Add a pet",
          "      requestBody:",
          "        content:",
          "          application/json:",
          "            schema:",
          "              type: object",
          "              properties:",
          "                name:",
          "                  type: string",
          "                  maxLength: 40 # short names only",
          "                nickname:",
          "                  type: string",
          "                  nullable: true",
          "              required: [name]",
          "      responses:",
          "        '200':",
          "          description: The pets",
          "          content:",
          "            application/json:",
          "              schema:",
          "                type: array",
          "                items: { type: string }",
          "",
        ].join("\n"),
      );
      const { code, stderr } = await cli(["--openapi", "--fix", "--write", "-p", "openai,anthropic", file]);
      // The array response is reported, not wrapped, so the run still fails on it.
      expect(code).toBe(1);
      expect(stderr).toContain("POST /pets 200 response, application/json");
      expect(stderr).toContain("openai/root-object");
      const written = await readFile(file, "utf8");
      expect(written).toContain("      summary: Add a pet\n");
      expect(written).toContain(
        [
          "                name:",
          "                  type: string",
          "                  description: Must be at most 40 characters long. # short names only",
          "                nickname:",
          "                  type: string",
          "                  nullable: true",
          "              required: [name, nickname]",
          "              additionalProperties: false",
        ].join("\n"),
      );
      expect(written).toContain("                type: array\n                items: { type: string }\n");
      expect(written).not.toContain("null\n");
      expect(written).not.toContain("result");
    });

    it("does not report a scalar parameter as a root that is not an object", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.yaml");
      await writeFile(
        file,
        [
          "openapi: 3.0.3",
          "paths:",
          "  /pets:",
          "    get:",
          "      parameters:",
          "        - name: limit",
          "          in: query",
          "          schema:",
          "            type: integer",
          "      responses:",
          "        '200':",
          "          description: OK",
          "          content:",
          "            application/json:",
          "              schema:",
          "                type: object",
          "                properties:",
          "                  count:",
          "                    type: integer",
          "                required: [count]",
          "                additionalProperties: false",
          "",
        ].join("\n"),
      );
      const { code, stdout } = await cli(["--openapi", "-p", "openai", file]);
      expect(stdout).not.toContain("openai/root-object");
      expect(stdout).not.toContain("parameter");
      expect(stdout).toContain("GET /pets 200 response, application/json");
      expect(code).toBe(0);
    });

    it("says where it looked when a document declares only parameters", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.json");
      const parameters = [{ name: "limit", in: "query", schema: { type: "integer" } }];
      await writeFile(file, JSON.stringify({ openapi: "3.0.3", paths: { "/pets": { get: { parameters } } } }));
      const { code, stderr } = await cli(["--openapi", "-p", "openai", file]);
      expect(code).toBe(2);
      expect(stderr).toContain("declares no schema under components.schemas or in a request body or response, ");
    });

    it("names the component whose definitions cannot take a copy", async () => {
      const file = await openApiFile({ Tag: tag, Pet: { ...pet, $defs: { Tag: { type: "string" } } } });
      const { code, stderr } = await cli(["--openapi", file]);
      expect(code).toBe(2);
      expect(stderr).toContain('Component "Pet": "$defs" already defines "Tag"');
    });

    it("rewrites each component in place with --fix, without the copies of the others", async () => {
      const file = await openApiFile({ Tag: tag, Pet: pet });
      const { code, stdout, stderr } = await cli(["--openapi", "--fix", "-p", "anthropic", file]);
      expect(code).toBe(0);
      const { components } = JSON.parse(stdout) as { components: { schemas: Record<string, unknown> } };
      expect(components.schemas.Tag).toEqual({
        ...tag,
        properties: { name: { type: "string", description: "Must be at least 1 character long." } },
      });
      expect(components.schemas.Pet).toEqual(pet);
      expect(stderr).toContain("#/components/schemas/Tag  Tag  (OpenAPI component)");
      expect(stderr.match(/anthropic\/no-string-length/g)).toHaveLength(1);
      expect(stderr).not.toContain("#/$defs");
    });

    it("rewrites an OpenAPI document written in YAML in place, its comments kept", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.yaml");
      await writeFile(
        file,
        [
          "openapi: 3.1.1",
          "components:",
          "  schemas:",
          "    # The pet's tag",
          "    Tag:",
          "      type: object",
          "      properties:",
          "        name: { type: string, minLength: 1 } # never empty",
          "      required: [name]",
          "      additionalProperties: false",
          "",
        ].join("\n"),
      );
      const { code } = await cli(["--openapi", "--fix", "--write", "-p", "anthropic", file]);
      expect(code).toBe(0);
      const written = await readFile(file, "utf8");
      expect(written).toContain("    # The pet's tag\n    Tag:");
      // The flow mapping stays on its line, spaced inside its braces as the file spaced it.
      expect(written).toContain("        name: { type: string, description: Must be at least 1 character long. } # never empty\n");
      expect(written).not.toContain("minLength");
    });

    it("keeps OpenAPI 3.0's nullable when it rewrites a YAML document in place", async () => {
      const dir = await mkdtemp(join(tmpdir(), "schemafit-"));
      const file = join(dir, "openapi.yaml");
      await writeFile(
        file,
        [
          "openapi: 3.0.3",
          "components:",
          "  schemas:",
          "    Pet:",
          "      type: object",
          "      properties:",
          "        nickname:",
          "          type: string",
          "          nullable: true # may be unset",
          "      additionalProperties: false",
          "",
        ].join("\n"),
      );
      const { code, stderr } = await cli(["--openapi", "--fix", "--write", "-p", "openai", file]);
      expect(code).toBe(0);
      const written = await readFile(file, "utf8");
      expect(written).toContain("          type: string\n          nullable: true # may be unset\n");
      expect(written).toContain("required:");
      expect(written).not.toContain("null\n");
      expect(stderr).toContain('Add nickname to "required".');
    });

    it("leaves the root of a component that is not an object unwrapped with --fix", async () => {
      const status = { type: "string", enum: ["available", "sold"] };
      const file = await openApiFile({ Status: status });
      const { code, stdout, stderr } = await cli(["--openapi", "--fix", "-p", "openai", file]);
      expect(code).toBe(1);
      expect((JSON.parse(stdout) as { components: { schemas: unknown } }).components.schemas).toEqual({ Status: status });
      expect(stderr).toContain("openai/root-object");
    });
  });
});
