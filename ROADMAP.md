# Roadmap

Each checkbox is one self-contained change: code, tests, docs, and a changelog entry. Items within a milestone are ordered; milestones can overlap. Anything marked **(needs evidence)** must not ship as an `error` rule until official documentation or a reproducible API response backs it up.

Want one of these sooner, or something that is not listed? [Open an issue](https://github.com/YasinzHyper/schemafit/issues/new/choose). Issues from users outrank this list.

## 0.2: Fixes, not just findings

- [x] Fix infrastructure: rules may attach a `fix` (a pure function from schema to schema); `lint` exposes which findings are fixable; `schemafit --fix --provider <id>` writes the rewritten schema to stdout or `--out`
- [x] Fix for `*/additional-properties-false`: add `additionalProperties: false`
- [x] Fix for `openai/all-required`: add missing keys to `required` and make them nullable (`type` array or `anyOf` with `null`)
- [x] Make a property nullable that has no `type` to extend: the fix for `openai/all-required` gives a bare `enum` the `type` its values share, since every nullable enum in the docs sits beside a `type`, and writes a `const` as the `enum` of one value it stands for, with `null` listed, in the spelling of the moderation example (checked 2026-11-26)
- [x] Make a `const` beside a `type` nullable for real: the `{ "type": "string", "const": "a" }` that Zod 4.6's `z.literal()` and Pydantic 2.14's `Literal` emit comes out of the fix as `{ "type": ["string", "null"], "enum": ["a", null] }`, where it used to keep a `const` that still ruled `null` out
- [ ] Make a property nullable whose `enum` values are of more than one type (`["a", 1]`), or whose `const` holds an object or an array, which the fix for `openai/all-required` requires as it is today. The first needs a `type` array of several types besides `"null"`, which the docs never show **(needs evidence)**; the second needs the comments on the entries inside the `const` to follow them to the first item of the `enum`, which a rename of the key alone does not do, and writes an `enum` that holds an object or an array, which the OpenAI docs never show either (checked 2026-12-06) **(needs evidence)**
- [ ] Keep an object whose `const` holds an object satisfiable under the fix for `*/additional-properties-false`: `{ "type": "object", "const": { "x": 0 } }` comes out with `"additionalProperties": false` and no `properties`, which rules out the key the `const` requires, so no value matches it. Listing the keys of the `const` under `properties` and `required` would keep it satisfiable, but no provider documents an object-valued `const`: the OpenAI docs show none, and the Anthropic docs allow "strings, numbers, booleans, or nulls only" (checked 2026-12-06) **(needs evidence)**
- [x] Fix for `openai/no-one-of`: rewrite `oneOf` to `anyOf`
- [x] Fix for `anthropic/no-numeric-constraints`, `no-string-length`, `array-constraints`: drop the keyword and append the constraint to `description`, mirroring what Anthropic's SDKs do
- [x] Fix for `*/unsupported-format`: drop `format`, describe it in `description`
- [x] Fix for `openai/unsupported-composition`: merge simple `allOf` branches (objects without conflicting keys) into one schema
- [x] Merge an `allOf` branch that is a `$ref`, by inlining the definition it points at, when that definition is used nowhere else and does not refer back to itself
- [x] Inline a `$ref` branch whose definition is used more than once, as a copy that leaves the original under `$defs`, because the alternative is an `allOf` no fix can resolve
- [x] Prune a `$defs` entry left with no references at all once its uses have been inlined. Needs a fix that may rewrite more than the subschema its finding points at
- [x] Prune definitions the input already left unreferenced, behind a flag (`--fix --prune-unused-defs`), because removing one the author wrote and never referenced is a different decision from removing one a rewrite orphaned
- [x] Merge an `allOf` branch that describes something other than an object — a string with an `enum`, a number with a `minimum` — which is what Pydantic emits for an annotated enum field, by intersecting the types and enum values and keeping the tighter of two bounds
- [x] Fix for `openai/root-object`: wrap a non-object root in `{ "result": ... }` and report the wrapper key
- [x] `--fix --provider all`: produce the most portable schema (the intersection of all providers)
- [x] Round-trip test: every example under `examples/` is rewritten for every provider and for all of them at once, and what `--fix` leaves behind is recorded per example, so a rewrite that stops working or a fix that starts covering one shows up as a diff
- [x] Fix for `anthropic/allof-ref`: the merge attached to `openai/unsupported-composition` resolves exactly this `allOf` of a `$ref`, but the Anthropic rule carries no fix of its own, so `--fix --provider anthropic` leaves an error the tool can in fact rewrite. `examples/invoice-tool.json` is the case
- [x] `--fix --write`: rewrite several files in place, so `--fix` can run as a pre-commit hook

## 0.3: More ways in

- [x] Multiple schemas per file: accept an array of tools and a full request body (`tools: [...]`), report per tool
- [x] Request-level Anthropic limits across all tools in a file: 20 strict tools, 24 optional parameters, 16 union parameters
- [x] Only lint the schemas a document sends strictly; `--all-tools` overrides. A declaration that sets `"strict": false` is left out, because the subset these rules describe is the one a provider accepts under strict decoding. One that says nothing about `strict` is still linted: OpenAI's Responses API normalizes such a tool into strict mode when the schema allows it, so the subset is what decides between strict and best-effort there, and only an explicit `"strict": false` is an opt-out
- [x] MCP `tools/list` response as input (`{ "tools": [{ "inputSchema": ... }] }`), which is the `tools: [...]` request body with the MCP spelling of the schema key
- [x] The JSON-RPC envelope an MCP `tools/list` response arrives in (`{ "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } }`), so a response captured straight off the wire can be linted without unwrapping it by hand first
- [x] Say what a JSON-RPC message that declares no schema is, instead of reporting it as a document that holds none: an error response names its `code` and `message`, a request or a notification names its `method`, so a captured call that failed reads as a failure rather than as an empty file
- [x] A JSON-RPC batch, which the specification defines as "an Array filled with Request objects" and which a response arrives in the same way, so a captured batch holding a `tools/list` response is read as an array of bare schemas today and each envelope in it is linted as if it were one
- [x] YAML input: a `.yaml` / `.yml` file, and stdin that is not JSON, read by a reader of our own, since a runtime dependency is not an option. The subset is the plain YAML a schema is written in, and anything outside it is refused by name and by line rather than guessed at
- [x] Fold a plain scalar continued on the next line, which the reader refuses today because folding it wrong is a misread rather than an error
- [x] Keep the more indented lines of a folded block scalar (`>`) as their own lines, which is what the specification says they are and what the reader refuses today, a line of nothing but spaces past the block's indentation among them
- [x] Fold a quoted scalar continued on the next line, which YAML folds exactly as it folds a plain one and the reader refuses by name today, now that the folding is there to reuse
- [x] Read a flow collection written over more than one line (`type: [string,` / `  "null"]`), which the reader refuses by name today and which a formatter produces for a list long enough to wrap
- [x] Read a block scalar with an explicit indentation indicator (`|2`, `>2`), which the reader refuses by name today. It is the only way to write a block whose first line of content is itself indented, which auto-detection reads as the block's indentation instead, and now that the more indented lines of a `>` block are kept, that is the one shape of them left out
- [x] Write YAML back out, so `--fix --write` can rewrite a `.yaml` file in place instead of pointing at `--out`. The comments a rewrite cannot keep are not dropped: `--write` refuses a file that holds one and names its lines
- [x] Keep the comments of a YAML file `--fix --write` rewrites, by carrying each one over to the line of the key it sits on or above, so a commented file can be fixed in place instead of refused
- [x] Carry a comment over an entry a fix renames or moves, which `--write` refuses today: the `oneOf` that becomes `anyOf`, and the keys of a root `openai/root-object` wraps, whose new pointers are known
- [x] Carry a comment over an entry a fix folds into `description`, which `--write` still refuses: the `minimum`, `maxLength`, or `format` the comment could go with to the `description` entry, which may not have existed before the fix and so has no line of its own yet
- [x] Keep the blank lines between the entries of a YAML file a rewrite touches, which the writer drops today, so two tool definitions a file kept apart stay apart
- [x] Keep the sequence of a YAML file a rewrite touches at its key's indentation, where the file writes it there, which the writer gave up for its own two-space block style
- [x] Keep the folded (`>`) description of a YAML file a rewrite touches wrapped where the file wrapped it, which the writer gives up today for a literal block
- [x] Keep a plain description a YAML file continues over several lines wrapped where the file wrapped it, which the writer put on one line. `examples/agent-tools.yaml` writes the `query` description that way
- [x] Keep a quoted description a YAML file continues over several lines wrapped where the file wrapped it, which the writer puts on one line today. Its lines have to be recorded off the raw text, since an escape or a run of spaces inside the quotes is a character of the string
- [x] Keep a plain description spread over lines wrapped when a comment follows its last line, which the writer puts on one line today because it writes a comment after an entry's first line, where it would end the scalar
- [x] Read a `#` after a space as a comment in a plain scalar that holds an unclosed quote (`description: say "hi # a note`). The reader looks for comments one line at a time and takes a quote after a space, a comma, or a bracket for the start of a quoted scalar, and the `#` for one of its characters, so it refuses that line, and reads a comment on the last line of a plain scalar spread over lines into the string. In YAML a quote in the middle of a plain scalar is a character like any other and opens nothing; the writer puts such a comment above the scalar today rather than lose it
- [x] Keep the indentation of each sequence where a YAML file mixes the two styles, which the writer reads off the file's first block sequence under a key today and applies to all of them. `examples/agent-tools.yaml` writes `required` both ways
- [x] Keep a list of scalars a YAML file writes in block style in block style, which the writer puts on one line in flow style today when it fits, so `required:` over `- status` comes out of a rewrite as `required: [status]`
- [x] Write a list of scalars a fix adds in block style where the YAML file writes every list of scalars that way, as PyYAML's `default_flow_style=False` does. A list the file did not hold has no style of its own to keep, so the `type: [integer, "null"]` that the fix for `openai/all-required` makes of a `type: integer` comes out in flow style even in a file with no flow sequence in it
- [x] Keep a flow mapping, and a flow sequence that holds one, on the line the YAML file wrote it on: an `items: {type: string}` or an `anyOf: [{type: string}, {type: "null"}]`, which the writer expands into block style today, so a rewrite shows up in the diff on lines no fix touched
- [x] Keep a flow collection a YAML file spreads one entry to a line on those lines (`anyOf:` over a `[` on a line of its own, one branch to a line, and a closing `]`, as Prettier breaks one that outgrew its line, or a JSON document saved as `.yaml`), which the writer expanded into block style, or put on one line for a list of scalars that fit there
- [x] Keep a flow collection a YAML file spreads over lines some other way on those lines: wrapped where its line ran out (`type: [string,` over `"null"]`), or with several entries to a line, which the writer still expands into block style or joins onto one line
- [x] Fold a plain scalar a YAML file continues on the next line inside a flow collection (`description: A short` over `title`), which the reader refused by name. PyYAML wraps a description that way inside a flow mapping, with `default_flow_style=None` for every property holding only scalars and with `default_flow_style=True` throughout, so a schema it dumped could not be linted at all
- [x] Keep a flow collection whose entries are spread over lines themselves on those lines, as `yaml.safe_dump(schema, default_flow_style=True)` wraps a whole schema at 80 columns, nested collections included, which the writer expands into block style, and keep a plain or quoted scalar wrapped inside one wrapped where the file wrapped it, which the writer puts on one line
- [x] Write a string plain where the YAML file wrote it plain and a plain scalar reads back as the same string: a description that starts with a digit (`description: 1` over `(lowest) to 5 (highest).`, as PyYAML wraps one), which the writer quoted because a plain scalar starting with one may read as a number, and so put on one line where the file wrapped it
- [x] Write a string that starts with `-`, `+`, or `.` plain where it reads back as itself (`-1 means no limit`, `.env files are skipped`), which the writer quoted. YAML 1.2 lets a plain scalar start with a `-` that a character other than a space follows, and `+` and `.` start a number only where the whole string is one, so such a string now goes through the checks a string that starts with a digit does, and what comes out under a sequence's dash is still read as one item
- [x] Write a string that starts with `~`, `<`, `=`, or with a `?` or `:` that a character other than a space follows, plain where it reads back as itself (`~/.config/app.json is read first`, `<= 5 items`, `:root and :host selectors`), which the writer quoted. `~`, `<`, and `=` are no YAML indicators at all, and PyYAML reads a plain scalar as something else only where the whole of it is `~`, `<<`, or `=`, which are still quoted; `?` and `:` start one outside a flow collection only, since inside one PyYAML takes `[?q=x]` for a mapping and refuses `[:root]`
- [x] Refuse by name a plain scalar that starts with `?` or `:` inside a flow collection, which the reader reads as the string YAML 1.2 makes of it (`[?q=x]` as `["?q=x"]`) while PyYAML reads a mapping there (`[{q=x: null}]`) or refuses the file (`[:root]`). The writer no longer writes either, but a file that holds one means something else to the tool that wrote it, and a misread schema is worse than an error
- [x] Wrap a flow collection a fix lengthens past its line the way the YAML file wraps its own, in a file that wraps one, rather than writing it in block style, and wrap one too long for a line of its own inside a collection the file wrapped, where block style is no option and the writer left it on one line however long it grew: the `{$defs: {addr: {properties: {category: {type: string}}, type: object}},` that opens a `yaml.safe_dump(schema, default_flow_style=True)` file came out of `--fix -p openai` as a first line of 132 characters. An entry pushed past the file's longest line by what a fix added before it starts a new line after its opening bracket too
- [x] Keep the wrapper `openai/root-object` puts around a root that a YAML file wraps over lines in flow style, wrapped the way the file wraps its collections, where the root, the collections around it, and everything wrapped inside the outermost of them went into block style
- [x] Wrap a plain or quoted description inside a root `openai/root-object` wraps, where the YAML file wrapped it over lines, at the words where its new line runs out, as PyYAML wraps one, rather than putting it on one line. The wrap moves it two levels deeper, so the lines the file wrapped it on no longer fit, and a long description now pushes its line past the file's longest
- [x] Wrap a plain description inside a flow collection that a fix adds a comma or a bracket to at its words too, double-quoted, the way a description a root `openai/root-object` wraps is now wrapped afresh, rather than writing it quoted on one line: the `Must be an absolute URI, such as https://example.com/a.` that a dropped `format` adds still carries such a description past the file's longest line
- [x] Wrap a description the YAML file wrote on one line inside a flow collection it wraps over lines, once a fix lengthens it past the file's longest line, at its words as PyYAML would, rather than leave it on one line however long it grows: the `description: The address of the page to keep.` beside a `format: uri` comes out of `--fix -p openai` on a line of 112 columns in a file `yaml.safe_dump(schema, default_flow_style=True)` wrapped within 85. The file gives no column of its own for such a string, so it would wrap within the collection's longest line, as a description a root `openai/root-object` wraps does
- [x] Keep the quote style of a string a YAML file quoted because a plain scalar would not read as it: PyYAML single-quotes one (`$ref: '#/$defs/addr'`), and the writer double-quotes every string it has to quote, so every `$ref` line of a file PyYAML wrote changes in a rewrite that keeps its layout otherwise
- [x] Quote a string a fix adds the way the YAML file quotes its own: the `'null'` PyYAML writes keeps its single quotes now, but the `"null"` the fix for `openai/all-required` adds beside it, and a key it adds to `required` that has to be quoted (`"on"`), are double-quoted, so a list a fix adds to mixes the two. Needs a way to tell which quote a file prefers, since PyYAML double-quotes a string single quotes cannot hold, so the first quoted string of a file it wrote may be double-quoted
- [x] Carry a comment and the quote of a `$ref` property over to the `anyOf` the fix for `openai/all-required` wraps it in (`$ref: '#/$defs/addr'` becomes `anyOf: [{$ref: ...}, {type: 'null'}]`), a move `AppliedFix.renames` does not report: `--write` refuses a file with a comment on that `$ref` line, and the `$ref` is quoted the way the file prefers rather than the way the file quoted it
- [x] Keep the quotes of a key or string a YAML file quoted where a plain scalar would read the same, which the writer leaves off. A JSON document saved as `.yaml` quotes every key and string, so a rewrite of one changes nearly every line even where the layout is kept, and Prettier keeps the quotes an author wrote. In a file that quotes every key, or every string, the ones a fix adds are quoted too, so a JSON document saved as `.yaml` comes out of a rewrite as JSON
- [x] Keep a document the YAML file writes as one flow collection on one line, such as minified JSON saved as `.yaml`, on its line once a fix lengthens it, which the writer put into block style at the root, as it does any flow collection that outgrows its line: the keys and strings kept their quotes, but the file was no longer JSON. A file that writes no space after its commas and colons keeps them that way, what a fix adds included, so minified JSON comes out minified
- [ ] Keep a comment inside a flow collection spread over lines on the line of the entry it belongs to, which the writer moves above the collection's key, or after it, as it does for a collection on one line, which has no line of its own for one
- [x] Keep a comment above a document the YAML file writes as one flow collection (`# Labels.` over `{type: array, ...}`) above it, which the writer moved to the end of the file: the reader attached it to no entry, since the document's first line opens no key, and the writer put what belongs to no entry after the document
- [ ] Keep a comment inside a document the YAML file writes as one flow collection, or after it on its last line (`required: [status]} # strict`), on the line it was on, which the writer moves to the end of the file today: no entry of the document starts a line, so the reader attaches the comment to none
- [x] OpenAPI documents: lint `components.schemas.*` with `--openapi`
- [x] `--fix --openapi`: rewrite each component and put it back under `components.schemas`, with the copies the bundle made under `$defs` taken out again, so a fix lands once in the component it belongs to
- [x] Translate OpenAPI 3.0's `nullable: true` into the `type` array that JSON Schema spells it as, under `--openapi`, and write it back as the keyword under `--fix --openapi`
- [x] Spell the `{ "type": "null" }` branch that the fix for `openai/all-required` adds to an `anyOf` property, or puts around a `$ref` property in a new `anyOf`, in a way an OpenAPI 3.0 document allows, or hold that fix back there: 3.0 has no `null` type, and a `nullable` beside a `$ref` takes no effect, so `--fix --openapi` writes a schema 3.0 tooling rejects today
- [x] Lint the schemas an OpenAPI document declares inline under `paths` (request bodies and responses), which `--openapi` left alone because only `components.schemas` is named for reuse
- [ ] Lint an operation's parameters as the one object a tool built from it would send: the path item's parameters merged with the operation's, an operation's parameter overriding the path's one with the same `name` and `in`. Needs a documented shape to assemble them into (which `in` locations become properties, what `required` maps to) and a way to point a finding about the assembled object at something the document declares, so it is left out today rather than each parameter's schema being checked as a root
- [x] `--fix --openapi` the schemas declared inline under `paths` and put each back where it was declared, which `--openapi` lints but the fix leaves as they are today
- [x] Read OpenAPI 3.0's `nullable` in the schemas declared inline under `paths`, and in the copies of the components bundled into them, the way `--openapi` reads it in the components
- [x] Lint the request bodies and responses an OpenAPI document declares outside `paths`: the operations of a `callbacks` entry, the top-level `webhooks` of 3.1, and the `requestBodies`, `responses`, `callbacks`, and `pathItems` kept under `components`
- [ ] Lint the schema of a header, in the `headers` of a response or under `components.headers`, and of a parameter kept under `components.parameters`, which `--openapi` leaves out for the reason it leaves an operation's parameters out: neither is ever the body of a request or a response, so a scalar one checked as a root would fail `openai/root-object` for nothing. Needs the shape the item about an operation's parameters asks for, or a reason a provider is sent one on its own
- [x] OpenAPI 3.2: read the request bodies and responses of a path item's `query` operation and of its `additionalOperations` map, and the Media Type Objects kept under `components.mediaTypes`, all of which the [3.2.0 specification](https://spec.openapis.org/oas/v3.2.0.html#path-item-object) adds and `--openapi` does not read (checked 2026-12-16)
- [ ] OpenAPI 3.2: decide whether to read the [`itemSchema`](https://spec.openapis.org/oas/v3.2.0.html#media-type-item-schema) of a Media Type Object, "a schema describing each item within a sequential media type" such as `application/jsonl` or `text/event-stream`, which `--openapi` leaves out. Each item is a document of its own, so it could be checked as a root the way a `schema` is, but no provider documents sending one, and a stream of events is not what a tool's arguments or a structured response are
- [x] Glob expansion on Windows shells, where the shell does not expand `*.json`
- [x] Brace expansion in a file pattern (`{tools,schemas}/*.json`), which bash and zsh perform and the expansion `schemafit` does itself left out, so the pattern matched only a directory named that
- [x] Sequence expressions in a file pattern's braces (`tool{1..3}.json`, `{a..c}`, zero-padded `{01..10}`), which bash expands and `schemafit` reads as literal text today
- [ ] Leave a brace group after a `$` as it was (`${a,b}`), which the [bash manual](https://www.gnu.org/software/bash/manual/html_node/Brace-Expansion.html) says is "not considered eligible for brace expansion" so as "to avoid conflicts with parameter expansion", and which `schemafit` expands as a group today
- [x] Measure the request-wide limits per message of a JSON-RPC batch rather than over the batch as a whole. A batch holds several independent responses, so the tools of all of them are counted as one request today, which is right for a client that means to send them together and wrong for one picking a server per call
- [ ] Measure a JSON-RPC batch as the one request a client sends all of its tools in, behind a flag, for a client that merges the `tools/list` responses of several calls into one request, which the per-message measurement now leaves uncounted
- [ ] Mark a schema the request sends non-strictly in the report header under `--all-tools`, so a finding against a tool that opted out of strict decoding reads as advisory rather than as something the provider would reject
- [ ] Report how many tools in a request body declared no schema and were skipped, so a file whose tools are all server tools says so rather than failing with "holds no schema to check"
- [ ] `$ref` resolution for `$id`/`$anchor`-based local references
- [ ] Draft-04/06 spellings: `id`, `definitions`, boolean `exclusiveMinimum`

## 0.4: Fits into your workflow

- [ ] Config file (`schemafit.config.json` or a `"schemafit"` key in `package.json`): providers, files, per-rule severity overrides, `off`
- [ ] Inline suppression with an `x-schemafit-ignore` keyword on a subschema
- [ ] `--format github`: GitHub Actions annotations (`::error file=...`)
- [ ] `--format sarif` for code scanning
- [ ] JSON source positions: report `file:line:column` for each finding, not only the JSON Pointer
- [ ] `--fix` a single schema of a document that holds several (`--only <pointer>`), which today is all or nothing
- [ ] Report the request-wide limits under `--fix` too, measured over the document as it comes out of the rewrite. Today only the lint path reports them, so a rewrite that pushes a request over the 24-parameter limit — making properties nullable adds union parameters — is not mentioned until the file is linted again
- [ ] Composite GitHub Action (`uses: YasinzHyper/schemafit@v0`) with a documented example workflow
- [ ] pre-commit hook definition (`.pre-commit-hooks.yaml`), on top of `--fix --write`
- [ ] `--fix --write` keeps the indentation of the file it rewrites instead of reformatting it with two spaces, so a repository that indents its schemas differently gets a diff of the fixes alone
- [ ] `schemafit explain <rule-id>`: print the rule's summary, notes, source, and a before/after example
- [ ] Vitest/Jest matcher: `expect(schema).toFitProvider("openai")`
- [ ] Publish to npm with provenance from a release workflow

## 0.5: More providers

Each provider lands with its documentation source, a verification date, and tests. Providers whose docs do not describe their schema subset get `warn` rules only.

- [ ] `openai-ft`: the stricter keyword set OpenAI documents for fine-tuned models
- [ ] Gemini function calling (`parameters`), which documents a different subset than structured output
- [ ] Azure OpenAI (differences from OpenAI, if any are documented)
- [ ] Amazon Bedrock Converse tool use
- [ ] Mistral
- [ ] xAI
- [ ] Cohere
- [ ] Groq
- [ ] Fireworks / Together (JSON mode with schema)
- [ ] Ollama (`format` with a JSON Schema) **(needs evidence)**
- [ ] llama.cpp JSON-Schema-to-GBNF converter limits
- [ ] vLLM / xgrammar / Outlines guided decoding limits
- [ ] `--provider` aliases and groups: `all`, `hosted`, `local`

## 0.6: The compatibility matrix

- [ ] Machine-readable feature table (`data/features.json`): keyword x provider -> supported / unsupported / undocumented, generated from the rules
- [ ] Generated `docs/matrix.md`, a "caniuse" for structured-output JSON Schema, linked from the README
- [ ] Static playground on GitHub Pages: paste a schema, see findings for every provider, runs fully in the browser
- [ ] Shareable playground links (schema encoded in the URL fragment)
- [ ] Per-rule documentation pages with a failing and a passing example each

## Rule backlog

Refinements to the existing providers. Small, and good first contributions.

- [ ] `anthropic/regex-quantifier-range`: warn on large `{n,m}` ranges, which the docs call out as unsupported without giving a threshold
- [x] `anthropic/no-one-of` and `anthropic/no-not`: the docs list `oneOf` ("use `anyOf` instead") and `not` as unsupported (checked 2026-12-04 and 2026-12-06). The `oneOf` finding carries the rename to `anyOf` that `openai/no-one-of` attaches, except beside a `type` or `properties`, where the docs reject an `anyOf` too
- [ ] Fix for the `oneOf` beside a `type` that `anthropic/no-one-of` holds back: move the `type` into each branch and rename the `oneOf` to `anyOf`, which accepts the same values. A `properties` beside it needs more care, because an `additionalProperties: false` in a branch only knows the properties beside it
- [ ] `anthropic/anyof-siblings`: the docs list "`anyOf` in the same schema object as keywords such as `type` or `properties`" as unsupported, "annotations such as `title` and `description`" excepted (checked 2026-12-04). `type` and `properties` are an `error`; any other keyword the "such as" leaves open can only be a `warn`. Until it exists, `--fix` for OpenAI and Anthropic together can still put an `anyOf` beside a `type` unreported: the `openai/no-one-of` rename applies where `anthropic/no-one-of` holds its own back
- [ ] `anthropic/allof-conflict`: the docs list "`allOf` with schemas that conflict (for example, different `type` values)" as unsupported (checked 2026-12-04). The intersection of types and enum values that the `openai/unsupported-composition` merge computes already tells when two branches have nothing in common
- [ ] `anthropic/enum-primitives` for `const` as well: the docs limit "`enum` and `const`" to "strings, numbers, booleans, or nulls only" (checked 2026-12-04), and the rule reads only `enum`
- [ ] Fix for the nested `allOf` that `anthropic/allof-nested-composition` reports: list its schemas in the outer `allOf`, which means the same. What they bring up with them, a `$ref` or an `anyOf`, is then reported in its own right
- [ ] Anthropic: `if`/`then`/`else`, `patternProperties`, `prefixItems` are neither listed as supported nor as unsupported **(needs evidence)**
- [ ] Fix for the `oneOf` finding inside `gemini/undocumented-keyword`: the same rename to `anyOf`, which the Gemini docs demonstrate. Needs a way to mark a rule as fixable for only some of its keywords
- [ ] Fix for `gemini/undocumented-format`: the same rewrite as the other providers. Held back because the Gemini docs list their formats with "such as", so a format that is merely undocumented may work, and dropping it would give up a constraint for nothing **(needs evidence)**
- [ ] `anthropic/reasoning-property`: the Anthropic docs warn that "a property that asks for the model's thinking or step-by-step reasoning might lead to a `reasoning_extraction` refusal" and suggest asking for a short explanation instead. Telling such a property apart needs a heuristic on its name and description, so it can only ever be a `warn`
- [ ] `anthropic/property-order`: informational note that required properties are emitted before optional ones
- [ ] `openai/ref-siblings`: keywords next to `$ref` **(needs evidence)**. Also blocks merging an `allOf` branch that carries a `$ref` beside other keywords, which the fix leaves alone today: the merged schema would put the reference next to those keywords, and the docs do not say whether that is read at all. The same unknown holds the `anthropic/allof-ref` inlining back from such a branch, where resolving the `$ref` and intersecting it with its siblings would be the fix
- [ ] Merge two `allOf` branches that both describe an array, by merging their `items` the way the object branches merge their `properties`. Today two different `items` are a conflict and the `allOf` is left alone
- [ ] `openai/root-ref`: root schema that is only a `$ref` **(needs evidence)**
- [ ] `openai/nullable-enum`: an enum on a nullable type must include `null` **(needs evidence)**. The docs' own optional-parameter example is `{ "type": ["string", "null"], "enum": ["F", "C"] }`, which argues the enum does *not* have to list `null`; checked 2026-09-19, 2026-10-23, and 2026-11-25. The moderation example spells it both ways under `strict: true`: its Go, Java, C#, and Ruby versions list `null` in the enum and its curl version does not, and neither is called wrong. To a JSON Schema validator, an enum without `null` rules it out, so a `warn` is the most this could be on the docs as they stand
- [ ] `gemini/nesting`: heuristic warning for "very large or deeply nested" schemas, with the threshold documented as a heuristic. The docs now say the API compiles a schema into a state machine with limits on "total states, branching paths, and nesting depth" and rejects one over them with `400 INVALID_ARGUMENT`, and name what grows it (long property names, `minItems`/`maxItems`, `minimum`/`maximum`, large `enum`s, `anyOf` branches, optional properties), still without a number; checked 2026-11-18
- [ ] `*/unresolved-ref`: a local `$ref` that points nowhere, for every provider
- [ ] `openai/dependencies`: draft-07 `dependencies`, which `dependentSchemas` and `dependentRequired` replaced, is reported by no rule today, so a schema written against draft-07 gets no finding for it where a 2020-12 one does
- [ ] `*/unused-definition`: informational note naming a definition nothing references, so the rewrite `--fix --prune-unused-defs` performs has a finding behind it like every other fix
- [ ] `*/empty-object`: an object with `additionalProperties: false` and no properties can only ever be `{}`. The Anthropic docs say as much: "The API accepts an object with empty or missing `properties`, but Claude can only return `{}` for it" (checked 2026-12-04)
- [ ] `*/missing-description`: opt-in style rule; descriptions measurably improve structured output quality
- [ ] Deduplicate findings that repeat per keyword on the same node into one finding listing all keywords
- [ ] Opt-in live verification script (`scripts/verify-live.mjs`) that sends tiny schemas to the real APIs using the contributor's own keys, to turn **(needs evidence)** items into facts. Never runs in CI

## Always

- Re-verify the rule with the oldest `verified` date against its `source`. Update the rule if the docs changed, otherwise bump the date.
- Keep `examples/` realistic: schemas generated by current Zod, Pydantic, and TypeBox versions.
