import { describe, expect, it } from "vitest";
import {
  handOff,
  memoryBlock,
  memoryIndex,
  nameFor,
  parseMemory,
  renderMemory,
  renderPages,
  treeOf,
  type Evidence,
  type Memory,
} from "./knowledge";

const memory = (patch: Partial<Memory> & Pick<Memory, "name">): Memory => ({
  kind: "convention",
  scope: "/",
  summary: `${patch.name} summary`,
  files: [],
  updated: "2026-09-01",
  body: "",
  ...patch,
});

const at = (iso: string) => Date.parse(iso);
/** Nothing cited has changed since any memory was written. */
const untouched: Evidence = { changed: () => 0, written: () => 0 };

describe("a memory file", () => {
  const cents = memory({
    name: "money-in-cents",
    scope: "src/cart",
    summary: "Money is an integer of cents; round only in money.ts",
    files: ["src/money.ts", "src/cart/totals.ts"],
    updated: "2026-10-01",
    body: "Never a float.\nCurrency travels beside the amount.",
  });

  it("reads back what it wrote", () => {
    expect(parseMemory(renderMemory(cents), "money-in-cents.md")).toEqual(cents);
  });

  it("takes its name from the file when the header has none, and tidies the scope", () => {
    const parsed = parseMemory(
      "---\nkind: pitfall\nscope: ./src/api/\nsummary: retries double-charge\n---\n",
      "x.md",
    );
    expect(parsed).toMatchObject({ name: "x", scope: "src/api", files: [] });
  });

  it("spells a cited folder the way its evidence is looked up", () => {
    // `www/docs/` would never match the listing's `www/docs`, and the memory would read as stale for ever.
    const parsed = parseMemory(
      "---\nkind: structure\nscope: www\nsummary: the docs site\nfiles: www\\docs\\, ./www/sidebars.ts\n---\n",
      "www.md",
    );
    expect(parsed?.files).toEqual(["www/docs", "www/sidebars.ts"]);
  });

  it("is not a memory without a kind or a summary", () => {
    expect(parseMemory("# notes\n", "a.md")).toBeNull();
    expect(parseMemory("---\nkind: idea\nsummary: s\n---\n", "a.md")).toBeNull();
    expect(parseMemory("---\nkind: decision\n---\n", "a.md")).toBeNull();
  });

  it("is named from its words", () => {
    expect(nameFor("Money is an integer of cents; round only in money.ts")).toBe(
      "money-is-an-integer-of-cents",
    );
  });
});

describe("what a conversation is handed", () => {
  const decision = memory({
    name: "no-installs",
    kind: "decision",
    summary: "Aime never makes the user install",
  });
  const cents = memory({
    name: "cart-cents",
    scope: "src/cart",
    summary: "Prices are integer cents, never floats",
  });
  const tokens = memory({ name: "auth-tokens", scope: "src/auth", summary: "Tokens expire after an hour" });

  it("is every memory, one line each, so the AI picks by meaning rather than Aime by words", () => {
    const block = memoryBlock([decision, cents, tokens], [], untouched) ?? "";
    expect(block).toContain("- decision `no-installs` (/) - Aime never makes the user install");
    expect(block).toContain("- convention `cart-cents` (src/cart) - Prices are integer cents, never floats");
    expect(block).toContain("- convention `auth-tokens` (src/auth)");
    expect(block).not.toContain("by folder");
  });

  it("is nothing for a project that remembers nothing yet", () => {
    expect(memoryBlock([], ["src/a.ts"], untouched)).toBeNull();
  });

  describe("a line goes STALE on the file's own time, not the day the header claims", () => {
    const cited = memory({ name: "cited", files: ["src/money.ts", "src/gone.ts"], updated: "2026-01-01" });
    const writtenAt = at("2026-09-20T10:00:00Z");

    it("when a cited file changed after the memory was written, or is gone", () => {
      const evidence: Evidence = {
        changed: (file) => (file === "src/money.ts" ? at("2026-09-20T10:05:00Z") : null),
        written: () => writtenAt,
      };
      expect(memoryBlock([cited], [], evidence)).toContain("STALE, changed since: src/money.ts, src/gone.ts");
    });

    it("not when the file changed earlier the same day, however old the header's date", () => {
      const evidence: Evidence = { changed: () => at("2026-09-20T09:55:00Z"), written: () => writtenAt };
      expect(memoryBlock([cited], [], evidence)).not.toContain("STALE, changed since");
    });
  });

  describe("past what a turn should carry", () => {
    /** A summary as long as the ones measured on a large project, about 350 characters a line. */
    const long = "x".repeat(320);
    const many = Array.from({ length: 300 }, (_, index) =>
      memory({
        name: `m${String(index)}`,
        scope: ["src/cart", "src/auth", "docs"][index % 3],
        summary: long,
        updated: `2026-09-${String(10 + (index % 20))}`,
      }),
    );
    const listedNames = (block: string) =>
      block
        .split("\n")
        .filter((line) => /^- \w+ `/.test(line))
        .map((line) => /`([^`]+)`/.exec(line)?.[1]);

    it("stays within its ceiling, and every memory is on a page it names", () => {
      const block = memoryBlock([decision, ...many], ["src/cart/totals.ts"], untouched) ?? "";
      expect(block.length).toBeLessThan(42_000);
      expect(block).toContain("## Every memory, by folder");
      expect(block).toContain("- src/auth and its subfolders: 100 · .aime/memory/index/src_auth.md");
      expect(block).toContain("- docs and its subfolders: 100 · .aime/memory/index/docs.md");
    });

    it("lists the user's decisions, then work in progress, then the folders in view", () => {
      const work = memory({ name: "half-done", kind: "work", scope: "docs", updated: "2026-01-01" });
      const names = listedNames(
        memoryBlock([...many, work, decision], ["src/cart/totals.ts"], untouched) ?? "",
      );
      expect(names).toContain("no-installs");
      expect(names).toContain("half-done");
      const cart = many.filter((held) => held.scope === "src/cart").map((held) => held.name);
      const auth = many.filter((held) => held.scope === "src/auth").map((held) => held.name);
      expect(names.filter((name) => cart.includes(name ?? ""))).toHaveLength(100);
      expect(names.filter((name) => auth.includes(name ?? "")).length).toBeLessThan(100);
    });

    it("splits a folder too large for one page into a page per subfolder", () => {
      const nested = Array.from({ length: 200 }, (_, index) =>
        memory({ name: `n${String(index)}`, scope: index % 2 === 0 ? "src/a" : "src/b", summary: long }),
      );
      const pages = renderPages([memory({ name: "top", scope: "src", summary: long }), ...nested]);
      expect(pages.map((page) => page.path)).toEqual([
        ".aime/memory/index/src.md",
        ".aime/memory/index/src_a.md",
        ".aime/memory/index/src_b.md",
      ]);
      expect(pages[0].content).toContain("# Memories for src itself\n");
      expect(pages[1].content).toContain("# Memories for src/a and its subfolders\n");
    });
  });
});

describe("what a resumed conversation is handed", () => {
  const a = memory({ name: "a", summary: "first" });
  const b = memory({ name: "b", scope: "src", summary: "second" });
  const indexOf = (memories: Memory[]) => memoryIndex(memories, [], untouched);

  it("is the whole index the first time", () => {
    const { block, handed } = handOff(indexOf([a, b]), null);
    expect(block).toContain("<aime_memory>");
    expect(block).toContain("`a` (/) - first");
    expect(Object.keys(handed ?? {})).toEqual(["memory:a", "memory:b"]);
  });

  it("is nothing while the index is unchanged", () => {
    const first = handOff(indexOf([a, b]), null);
    expect(handOff(indexOf([a, b]), first.handed).block).toBeNull();
  });

  it("is only the lines that changed, and the names that left", () => {
    const first = handOff(indexOf([a, b]), null);
    const c = memory({ name: "c", summary: "third" });
    const { block } = handOff(indexOf([{ ...a, summary: "first, corrected" }, c]), first.handed);
    expect(block).toContain("<aime_memory_changes>");
    expect(block).toContain("`a` (/) - first, corrected");
    expect(block).toContain("`c` (/) - third");
    expect(block).not.toContain("`b` (src) - second");
    expect(block).toContain("No longer listed - deleted, or now only on its folder's page: `b`");
  });

  it("is nothing, and holds nothing, once the project remembers nothing", () => {
    expect(handOff(null, { "memory:a": "0" })).toEqual({ block: null, handed: null });
  });
});

describe("the pages of a large index", () => {
  it("are none while the block already lists every memory", () => {
    expect(renderPages([memory({ name: "a", scope: "src" }), memory({ name: "b" })])).toEqual([]);
  });

  it("are one per folder past the ceiling, every memory of the folder on it", () => {
    const long = "x".repeat(320);
    const many = Array.from({ length: 250 }, (_, index) =>
      memory({ name: `m${String(index)}`, scope: index % 2 === 0 ? "src/cart" : "/", summary: long }),
    );
    const pages = renderPages(many);
    expect(pages.map((page) => page.path)).toEqual([
      ".aime/memory/index/_root.md",
      ".aime/memory/index/src_cart.md",
    ]);
    expect(pages[0].content).toContain("# Memories for / itself\n");
    expect(pages[0].content).toContain("- convention `m1` (/)");
    expect(pages[1].content).toContain("- convention `m0` (src/cart)");
  });

  it("is a tree with the whole project at its root", () => {
    expect(
      treeOf([memory({ name: "a", scope: "src" }), memory({ name: "b" })]).map((node) => node.scope),
    ).toEqual(["/", "src"]);
  });
});
