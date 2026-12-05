import { describe, expect, it } from "vitest";
import type { Evidence, Memory } from "./knowledge";
import { workNotesFor, type PreviousTurn, type WorkNotesInput } from "./workNotes";

const memory = (patch: Partial<Memory> & Pick<Memory, "name">): Memory => ({
  kind: "work",
  scope: "/",
  summary: `${patch.name} summary`,
  files: [],
  updated: "2026-12-01",
  body: "",
  ...patch,
});

/** Evidence whose memory files were written at the given times, by name. */
const writtenAt = (times: Record<string, number>): Evidence => ({
  changed: () => 0,
  written: (note) => times[note.name] ?? 0,
});

const migration = memory({
  name: "orders-migration",
  body: "Done: schema. Left: backfill.\nFailed: online ALTER.",
});
const input = (patch: Partial<WorkNotesInput> = {}): WorkNotesInput => ({
  memories: [migration],
  evidence: writtenAt({ "orders-migration": 100 }),
  freshConversation: false,
  previous: null,
  ...patch,
});
const turn = (patch: Partial<PreviousTurn> = {}): PreviousTurn => ({
  signature: "orders-migration@100",
  changedFiles: ["src/orders.ts"],
  ...patch,
});

describe("work notes a conversation starts with", () => {
  it("hands the open notes, in full, to a conversation that holds none of the memory", () => {
    const { block } = workNotesFor(input({ freshConversation: true }));
    expect(block).toContain("<aime_work_in_progress>");
    expect(block).toContain("Failed: online ALTER.");
  });

  it("hands nothing to a conversation that already has them", () => {
    expect(workNotesFor(input()).block).toBeNull();
  });

  it("hands nothing when the project has no work in progress", () => {
    const decision = memory({ name: "money-in-cents", kind: "decision" });
    expect(workNotesFor(input({ memories: [decision], freshConversation: true })).block).toBeNull();
  });

  it("keeps the newest notes when they do not all fit", () => {
    const filler = "x".repeat(5_000);
    const old = memory({ name: "old-work", body: filler });
    const recent = memory({ name: "recent-work", body: filler });
    const { block } = workNotesFor({
      ...input({ freshConversation: true }),
      memories: [old, recent],
      evidence: writtenAt({ "old-work": 1, "recent-work": 2 }),
    });
    expect(block).toContain("recent-work");
    expect(block).not.toContain("old-work");
  });
});

describe("the reminder to keep the notes", () => {
  it("fires when the last turn changed files and the notes did not move", () => {
    const { block } = workNotesFor(input({ previous: turn() }));
    expect(block).toContain("<aime_work_note_reminder>");
    expect(block).toContain("changed 1 file(s)");
  });

  it("stays quiet when a note was written since", () => {
    const evidence = writtenAt({ "orders-migration": 200 });
    expect(workNotesFor(input({ previous: turn(), evidence })).block).toBeNull();
  });

  it("stays quiet when the AI deleted its note because the work is done", () => {
    expect(workNotesFor(input({ previous: turn(), memories: [] })).block).toBeNull();
  });

  it("stays quiet when a note was created and none existed before", () => {
    expect(workNotesFor(input({ previous: turn({ signature: "" }) })).block).toBeNull();
  });

  it("stays quiet for a turn that changed no file", () => {
    expect(workNotesFor(input({ previous: turn({ changedFiles: [] }) })).block).toBeNull();
  });

  it("does not count memory being kept as work being done", () => {
    const previous = turn({ changedFiles: [".aime/memory/orders-migration.md"] });
    expect(workNotesFor(input({ previous })).block).toBeNull();
  });

  it("travels with the open notes when the conversation was also compacted", () => {
    const { block } = workNotesFor(input({ previous: turn(), freshConversation: true }));
    expect(block).toContain("<aime_work_in_progress>");
    expect(block).toContain("<aime_work_note_reminder>");
  });
});

describe("the signature", () => {
  it("moves when a note is rewritten and not otherwise", () => {
    const first = workNotesFor(input()).signature;
    expect(workNotesFor(input()).signature).toBe(first);
    expect(workNotesFor(input({ evidence: writtenAt({ "orders-migration": 101 }) })).signature).not.toBe(
      first,
    );
  });
});
