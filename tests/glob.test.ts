import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  expandBraces,
  expandGlob,
  expandPattern,
  isGlob,
  MAX_ALTERNATIVES,
  segmentRegex,
  TooManyAlternativesError,
} from "../src/glob.js";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "schemafit-glob-"));
  const files = [
    "a.json",
    "b.json",
    "c.yaml",
    ".hidden.json",
    "nested/d.json",
    "nested/deeper/e.json",
    "nested/deeper/f.yml",
    ".git/g.json",
    "tool1.json",
    "tool2.json",
    "tool10.json",
  ];
  for (const file of files) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), "{}");
  }
  await mkdir(join(root, "dir.json"));
});

const under = (matches: string[]): string[] => matches.map((match) => match.slice(root.length + 1));

describe("isGlob", () => {
  it("tells a pattern from a path", () => {
    expect(isGlob("schemas/*.json")).toBe(true);
    expect(isGlob("schemas/tool?.json")).toBe(true);
    expect(isGlob("schemas/tool[12].json")).toBe(true);
    expect(isGlob("schemas/**/x.json")).toBe(true);
    expect(isGlob("schemas/tool.json")).toBe(false);
    expect(isGlob("schemas/tool[1.json")).toBe(false);
    expect(isGlob("-")).toBe(false);
  });

  it("reads an escaped wildcard as a literal character, except on Windows", () => {
    expect(isGlob("schemas/\\*.json", { windows: false })).toBe(false);
    expect(isGlob("schemas\\*.json", { windows: true })).toBe(true);
  });
});

describe("expandBraces", () => {
  it("expands each alternative of a group in the order bash writes them", () => {
    expect(expandBraces("{tools,schemas}/*.json")).toEqual(["tools/*.json", "schemas/*.json"]);
    expect(expandBraces("{a,b}{1,2}")).toEqual(["a1", "a2", "b1", "b2"]);
    expect(expandBraces("x{a,b{c,d}}y")).toEqual(["xay", "xbcy", "xbdy"]);
    expect(expandBraces("tool{,s}.json")).toEqual(["tool.json", "tools.json"]);
    expect(expandBraces("{a/b,c}/*.json")).toEqual(["a/b/*.json", "c/*.json"]);
  });

  it("reads a brace with no comma in its group, or one that never closes, as a literal", () => {
    expect(expandBraces("{a}.json")).toEqual(["{a}.json"]);
    expect(expandBraces("{}a")).toEqual(["{}a"]);
    expect(expandBraces("{a,b")).toEqual(["{a,b"]);
    expect(expandBraces("{{a,b}")).toEqual(["{a", "{b"]);
    expect(expandBraces("{a,{b}}")).toEqual(["a", "{b}"]);
    expect(expandBraces("{a,b}}")).toEqual(["a}", "b}"]);
    expect(expandBraces("{1..a}.json")).toEqual(["{1..a}.json"]);
  });

  it("keeps an escaped brace or comma out of a group, except on Windows", () => {
    expect(expandBraces("{a\\,b}", { windows: false })).toEqual(["{a\\,b}"]);
    expect(expandBraces("\\{a,b\\}", { windows: false })).toEqual(["\\{a,b\\}"]);
    expect(expandBraces("{a,b\\}c}", { windows: false })).toEqual(["a", "b\\}c"]);
    expect(expandBraces("x\\{a,b}", { windows: true })).toEqual(["x\\a", "x\\b"]);
  });

  it("makes a pattern of a path that holds a group, and of no other brace", () => {
    expect(isGlob("{a,b}.json")).toBe(true);
    expect(isGlob("{a}.json")).toBe(false);
    expect(isGlob("{a,b.json")).toBe(false);
  });

  // Each expected expansion here is what bash 5.2 makes of the same word, with variables set so
  // that a `${a,b}` brace expansion wrote as `$a` and `$b` would print differently from one it left.
  it("opens no group at a ${, nor at a brace inside it, up to the } that closes it", () => {
    expect(expandBraces("${a,b}")).toEqual(["${a,b}"]);
    expect(expandBraces("${1..3}.json")).toEqual(["${1..3}.json"]);
    expect(expandBraces("${a:-{x,y}}")).toEqual(["${a:-{x,y}}"]);
    expect(expandBraces("{x,${a,b}}")).toEqual(["x", "${a,b}"]);
    expect(expandBraces("{x,y${a:-z,w}}")).toEqual(["x", "y${a:-z,w}"]);
  });

  it("expands a group before or after the } that closes a ${, and one after a $ with no brace", () => {
    expect(expandBraces("${a}{x,y}")).toEqual(["${a}x", "${a}y"]);
    expect(expandBraces("x${a,b}{1,2}")).toEqual(["x${a,b}1", "x${a,b}2"]);
    expect(expandBraces("{p,q}${a,b}")).toEqual(["p${a,b}", "q${a,b}"]);
    expect(expandBraces("${a:-{x,y}}{1,2}")).toEqual(["${a:-{x,y}}1", "${a:-{x,y}}2"]);
    expect(expandBraces("x{$a,b}")).toEqual(["x$a", "xb"]);
  });

  it("opens no group after a ${ no } closes, to the end of the pattern", () => {
    expect(expandBraces("${a:-{}{1,2}")).toEqual(["${a:-{}{1,2}"]);
    expect(expandBraces("${a{x,y}{1,2}")).toEqual(["${a{x,y}{1,2}"]);
    expect(expandBraces("${a,b")).toEqual(["${a,b"]);
  });

  it("reads a ${ after a \\ as a $ before a group, and a \\} inside one as no end of it, except on Windows", () => {
    expect(expandBraces("\\${a,b}", { windows: false })).toEqual(["\\$a", "\\$b"]);
    expect(expandBraces("${a:-\\}}{x,y}", { windows: false })).toEqual(["${a:-\\}}x", "${a:-\\}}y"]);
    expect(expandBraces("${a:-\\}{x,y}", { windows: false })).toEqual(["${a:-\\}{x,y}"]);
    expect(expandBraces("\\${a,b}", { windows: true })).toEqual(["\\${a,b}"]);
    expect(expandBraces("${a:-\\}{x,y}", { windows: true })).toEqual(["${a:-\\}x", "${a:-\\}y"]);
  });

  it("makes no pattern of a path whose only group follows a ${", () => {
    expect(isGlob("${a,b}.json")).toBe(false);
    expect(isGlob("${a:-{x,y}}.json")).toBe(false);
    expect(isGlob("${a}/{x,y}.json")).toBe(true);
    expect(isGlob("${a,b}/*.json")).toBe(true);
  });
});

// Each expected expansion here is what bash 5.2 prints for the same pattern with `printf '%s\n'`.
describe("expandBraces with a sequence expression", () => {
  it("expands a sequence of integers into each term, up or down", () => {
    expect(expandBraces("tool{1..3}.json")).toEqual(["tool1.json", "tool2.json", "tool3.json"]);
    expect(expandBraces("{3..1}")).toEqual(["3", "2", "1"]);
    expect(expandBraces("{-1..2}")).toEqual(["-1", "0", "1", "2"]);
    expect(expandBraces("{+1..3}")).toEqual(["1", "2", "3"]);
    expect(expandBraces("{5..5}")).toEqual(["5"]);
  });

  it("steps by the size of the increment, in the direction from x to y, and by 1 for an increment of 0", () => {
    expect(expandBraces("{1..10..3}")).toEqual(["1", "4", "7", "10"]);
    expect(expandBraces("{1..10..-3}")).toEqual(["1", "4", "7", "10"]);
    expect(expandBraces("{10..1..3}")).toEqual(["10", "7", "4", "1"]);
    expect(expandBraces("{1..3..0}")).toEqual(["1", "2", "3"]);
    expect(expandBraces("{1..9..100}")).toEqual(["1"]);
  });

  it("pads every term with zeros to the longer bound where either begins with a zero", () => {
    expect(expandBraces("{01..10}")).toEqual(["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]);
    expect(expandBraces("{1..010..3}")).toEqual(["001", "004", "007", "010"]);
    expect(expandBraces("{100..098}")).toEqual(["100", "099", "098"]);
    expect(expandBraces("{-01..2}")).toEqual(["-01", "000", "001", "002"]);
    expect(expandBraces("{-10..-08}")).toEqual(["-10", "-09", "-08"]);
    expect(expandBraces("{0..2}")).toEqual(["0", "1", "2"]);
    expect(expandBraces("{-0..2}")).toEqual(["0", "1", "2"]);
    expect(expandBraces("{1..10..03}")).toEqual(["1", "4", "7", "10"]);
  });

  it("expands a sequence of letters through the characters between them", () => {
    expect(expandBraces("{a..e}")).toEqual(["a", "b", "c", "d", "e"]);
    expect(expandBraces("{e..a..2}")).toEqual(["e", "c", "a"]);
    // Bash prints the lone backslash as an empty word, which its quote removal leaves of it.
    expect(expandBraces("{Y..b}")).toEqual(["Y", "Z", "[", "\\", "]", "^", "_", "`", "a", "b"]);
  });

  it("combines with the other groups of a pattern, and inside them", () => {
    expect(expandBraces("v{1..2}/*.{json,yaml}")).toEqual(["v1/*.json", "v1/*.yaml", "v2/*.json", "v2/*.yaml"]);
    expect(expandBraces("{x,{1..3}}")).toEqual(["x", "1", "2", "3"]);
    expect(expandBraces("{{1..3}}")).toEqual(["{1}", "{2}", "{3}"]);
    expect(expandBraces("{1..2}}")).toEqual(["1}", "2}"]);
  });

  it("leaves a group as it was where it holds no sequence bash would expand", () => {
    expect(expandBraces("{a..1}")).toEqual(["{a..1}"]);
    expect(expandBraces("{aa..c}")).toEqual(["{aa..c}"]);
    expect(expandBraces("{1.5..3}")).toEqual(["{1.5..3}"]);
    expect(expandBraces("{1..3..}")).toEqual(["{1..3..}"]);
    expect(expandBraces("{1...3}")).toEqual(["{1...3}"]);
    expect(expandBraces("{1..3..1..2}")).toEqual(["{1..3..1..2}"]);
    expect(expandBraces("{!..#}")).toEqual(["{!..#}"]);
    // A comma makes the group a list of alternatives, and "1..3" is one of them.
    expect(expandBraces("{1..3,5}")).toEqual(["1..3", "5"]);
  });

  it("leaves a sequence whose integers bash cannot hold as it was", () => {
    expect(expandBraces("{9223372036854775806..9223372036854775807}")).toEqual(["9223372036854775806", "9223372036854775807"]);
    expect(expandBraces("{9223372036854775807..9223372036854775808}")).toEqual(["{9223372036854775807..9223372036854775808}"]);
    expect(expandBraces("{-9223372036854775809..1}")).toEqual(["{-9223372036854775809..1}"]);
    expect(expandBraces("{1..3..99999999999999999999}")).toEqual(["{1..3..99999999999999999999}"]);
    expect(expandBraces("{1..3..-9223372036854775809}")).toEqual(["{1..3..-9223372036854775809}"]);
  });

  it("leaves a sequence of more terms than bash 5.2 counts in an int as it was", () => {
    expect(expandBraces("tool{1..3000000000}.json")).toEqual(["tool{1..3000000000}.json"]);
    expect(expandBraces("{0..9223372036854775807}")).toEqual(["{0..9223372036854775807}"]);
    // INT_MAX - 1 terms, one more than bash 5.2 writes, counted the way it counts them.
    expect(expandBraces("{1..2147483646}")).toEqual(["{1..2147483646}"]);
    expect(expandBraces("{0..4294967290..2}")).toEqual(["{0..4294967290..2}"]);
    expect(expandBraces("{-2147483645..0}")).toEqual(["{-2147483645..0}"]);
    expect(isGlob("tool{1..3000000000}.json")).toBe(false);
  });

  it("leaves a sequence as it was where the distance between its bounds overflows the way bash 5.2 tests it", () => {
    expect(expandBraces("{-1..9223372036854775806..9223372036854775807}")).toEqual(["{-1..9223372036854775806..9223372036854775807}"]);
    expect(expandBraces("{-1..9223372036854775804..9223372036854775807}")).toEqual(["-1"]);
    expect(expandBraces("{6..-9223372036854775800..9223372036854775807}")).toEqual(["{6..-9223372036854775800..9223372036854775807}"]);
    expect(expandBraces("{5..-9223372036854775800..9223372036854775807}")).toEqual(["5"]);
    // SUBOVERFLOW tests a positive first bound for underflow alone, and a first bound of 0 not at all.
    expect(expandBraces("{1..9223372036854775807..9223372036854775807}")).toEqual(["1"]);
    expect(expandBraces("{0..9223372036854775807..9223372036854775807}")).toEqual(["0", "9223372036854775807"]);
  });

  it("refuses an increment of INTMAX_MIN only where the sequence counts up, as bash 5.2 does", () => {
    expect(expandBraces("{1..3..-9223372036854775808}")).toEqual(["{1..3..-9223372036854775808}"]);
    expect(expandBraces("{3..1..-9223372036854775808}")).toEqual(["3"]);
    expect(expandBraces("{3..3..-9223372036854775808}")).toEqual(["3"]);
    expect(expandBraces("{a..c..-9223372036854775808}")).toEqual(["{a..c..-9223372036854775808}"]);
    expect(expandBraces("{c..a..-9223372036854775808}")).toEqual(["c"]);
  });

  it("leaves a sequence with an escaped brace or dot as it was, and expands one after a \\ on Windows, where it escapes nothing", () => {
    expect(expandBraces("{1\\..3}", { windows: false })).toEqual(["{1\\..3}"]);
    expect(expandBraces("x\\{1..2}", { windows: false })).toEqual(["x\\{1..2}"]);
    expect(expandBraces("x\\{1..2}", { windows: true })).toEqual(["x\\1", "x\\2"]);
  });

  it("makes a pattern of a path that holds a sequence, even one of a single term", () => {
    expect(isGlob("tool{1..3}.json")).toBe(true);
    expect(isGlob("tool{5..5}.json")).toBe(true);
    expect(isGlob("tool{1..a}.json")).toBe(false);
  });
});

describe("expandBraces with more patterns than it expands", () => {
  it("expands a pattern into as many patterns as MAX_ALTERNATIVES", () => {
    expect(MAX_ALTERNATIVES).toBe(100_000);
    const terms = expandBraces(`tool{1..${MAX_ALTERNATIVES}}.json`);
    expect(terms).toHaveLength(MAX_ALTERNATIVES);
    expect(terms.at(-1)).toBe(`tool${MAX_ALTERNATIVES}.json`);
  });

  it("throws for one more, naming the pattern and how many it stands for", () => {
    const pattern = `tool{1..${MAX_ALTERNATIVES + 1}}.json`;
    expect(() => expandBraces(pattern)).toThrow(TooManyAlternativesError);
    expect(() => expandBraces(pattern)).toThrow(
      `tool{1..100001}.json expands to 100001 patterns; schemafit expands a pattern into at most 100000.`,
    );
  });

  it("counts the patterns before writing any, so a sequence bash would write in full throws at once", () => {
    // INT_MAX - 2 terms, the most bash 5.2 writes.
    expect(() => expandBraces("{1..2147483645}")).toThrow("{1..2147483645} expands to 2147483645 patterns");
    expect(() => expandBraces("{1..1000}{1..1000}")).toThrow("{1..1000}{1..1000} expands to 1000000 patterns");
    expect(() => expandBraces("{a,b}".repeat(40))).toThrow("expands to 1099511627776 patterns");
    expect(() => expandBraces("{x,{1..100000}}")).toThrow("{x,{1..100000}} expands to 100001 patterns");
  });

  it("still tells such a pattern from a path, without expanding it", async () => {
    expect(isGlob("tool{1..150000000}.json")).toBe(true);
    expect(isGlob("{a,b}".repeat(40))).toBe(true);
    await expect(expandPattern("tool{1..150000000}.json")).rejects.toThrow(TooManyAlternativesError);
  });
});

describe("segmentRegex", () => {
  it("matches one name of a directory", () => {
    expect(segmentRegex("*.json", false).test("a.json")).toBe(true);
    expect(segmentRegex("*.json", false).test("a.yaml")).toBe(false);
    expect(segmentRegex("tool?.json", false).test("tool1.json")).toBe(true);
    expect(segmentRegex("tool?.json", false).test("tool10.json")).toBe(false);
    expect(segmentRegex("tool[!1].json", false).test("tool2.json")).toBe(true);
    expect(segmentRegex("tool[!1].json", false).test("tool1.json")).toBe(false);
    expect(segmentRegex("[a-b].json", false).test("b.json")).toBe(true);
  });

  it("ignores case on Windows only", () => {
    expect(segmentRegex("*.JSON", true).test("a.json")).toBe(true);
    expect(segmentRegex("*.JSON", false).test("a.json")).toBe(false);
  });
});

// These patterns are written with `/` under a temporary directory and read the way the platform
// reads them, since a Windows path read with POSIX escapes names a file that is not there.
describe("expandGlob", () => {
  it("expands a star within one directory, sorted, without the directories it also matches", async () => {
    expect(under(await expandGlob(`${root}/*.json`))).toEqual([
      "a.json",
      "b.json",
      "tool1.json",
      "tool10.json",
      "tool2.json",
    ]);
  });

  it("leaves names that start with a dot to a pattern that starts with one", async () => {
    expect(under(await expandGlob(`${root}/.*.json`))).toEqual([".hidden.json"]);
  });

  it("matches one character with ? and a set with brackets", async () => {
    expect(under(await expandGlob(`${root}/tool?.json`))).toEqual(["tool1.json", "tool2.json"]);
    expect(under(await expandGlob(`${root}/[ab].json`))).toEqual(["a.json", "b.json"]);
  });

  it("expands ** to any number of directories, including none, and skips hidden ones", async () => {
    expect(under(await expandGlob(`${root}/**/*.json`))).toEqual([
      "a.json",
      "b.json",
      "nested/d.json",
      "nested/deeper/e.json",
      "tool1.json",
      "tool10.json",
      "tool2.json",
    ]);
    expect(under(await expandGlob(`${root}/nested/**`))).toEqual([
      "nested/d.json",
      "nested/deeper/e.json",
      "nested/deeper/f.yml",
    ]);
  });

  it("puts a wildcard in a directory name as well as in the file name", async () => {
    expect(under(await expandGlob(`${root}/n*/*/*.y*`))).toEqual(["nested/deeper/f.yml"]);
  });

  // Creating a symbolic link takes a privilege a Windows account does not have by default.
  it.skipIf(process.platform === "win32")("follows a symbolic link to a file or a directory, but not through **", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-glob-link-"));
    await writeFile(join(dir, "real.json"), "{}");
    await symlink(join(dir, "real.json"), join(dir, "link.json"));
    await symlink(root, join(dir, "loop"));
    const matches = (await expandGlob(`${dir}/**/*.json`)).map((m) => m.slice(dir.length + 1));
    expect(matches).toEqual(["link.json", "real.json"]);
    const through = (await expandGlob(`${dir}/lo*/a.json`)).map((m) => m.slice(dir.length + 1));
    expect(through).toEqual(["loop/a.json"]);
  });

  it("returns nothing for a pattern that matches no file, and a path as it is", async () => {
    expect(await expandGlob(`${root}/*.toml`)).toEqual([]);
    expect(await expandGlob(`${root}/missing/*.json`)).toEqual([]);
    expect(await expandGlob(`${root}/missing.json`)).toEqual([`${root}/missing.json`]);
  });

  // A path with backslashes in it names a different file on any other system.
  it.runIf(process.platform === "win32")("reads backslashes as separators on Windows, and keeps them in the matches", async () => {
    const pattern = `${root}\\nested\\*.JSON`;
    expect(under(await expandGlob(pattern, { windows: true }))).toEqual(["nested\\d.json"]);
    expect(under(await expandGlob(`${root}\\**\\f.yml`, { windows: true }))).toEqual(["nested\\deeper\\f.yml"]);
  });

  it("matches each alternative of a brace expression in turn, each sorted, and a file two match once", async () => {
    expect(under(await expandGlob(`${root}/{nested/deeper,nested}/*.{json,yml}`))).toEqual([
      "nested/deeper/e.json",
      "nested/deeper/f.yml",
      "nested/d.json",
    ]);
    expect(under(await expandGlob(`${root}/{tool?,tool1}.json`))).toEqual(["tool1.json", "tool2.json"]);
  });

  it("reports what each alternative matches, and names a path one spells without a wildcard", async () => {
    const expansions = await expandPattern(`${root}/{c.yaml,missing.json,*.toml}`);
    expect(expansions.map(({ pattern, matches }) => ({ pattern: pattern.slice(root.length + 1), matches: under(matches) }))).toEqual([
      { pattern: "c.yaml", matches: ["c.yaml"] },
      { pattern: "missing.json", matches: ["missing.json"] },
      { pattern: "*.toml", matches: [] },
    ]);
  });

  it.skipIf(process.platform === "win32")("drops the escapes of a path a brace expansion spells", async () => {
    expect(await expandGlob("{a,b\\}c}.json")).toEqual(["a.json", "b}c.json"]);
    expect(await expandGlob("b\\}{1..1}.json")).toEqual(["b}1.json"]);
  });

  it("matches each term of a sequence in turn", async () => {
    expect(under(await expandGlob(`${root}/tool{1..2}.json`))).toEqual(["tool1.json", "tool2.json"]);
    expect(under(await expandGlob(`${root}/tool{10..1..9}.*`))).toEqual(["tool10.json", "tool1.json"]);
    expect(under(await expandGlob(`${root}/{a..c}.*`))).toEqual(["a.json", "b.json", "c.yaml"]);
  });

  it("keeps the text in front of the first wildcard as it was written", async () => {
    expect(await expandGlob(`${root}//nested/*.json`)).toEqual([`${root}//nested/d.json`]);
  });

  it("matches a directory named with a ${ group as it is spelled, and expands the groups around it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "schemafit-glob-"));
    await mkdir(join(dir, "${a,b}"));
    await writeFile(join(dir, "${a,b}", "x.json"), "{}");
    await writeFile(join(dir, "${a,b}", "y.yaml"), "{}");
    const found = (matches: string[]): string[] => matches.map((match) => match.slice(dir.length + 1));
    expect(found(await expandGlob(`${dir}/\${a,b}/*.json`))).toEqual(["${a,b}/x.json"]);
    expect(found(await expandGlob(`${dir}/\${a,b}/*.{json,yaml}`))).toEqual(["${a,b}/x.json", "${a,b}/y.yaml"]);
  });
});
