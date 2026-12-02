import { describe, expect, it } from "vitest";
import { conversationReplay } from "./conversationReplay";

describe("the conversation told to a new session", () => {
  it("names who said what, oldest first", () => {
    const replay = conversationReplay([
      { role: "user", text: "Remember PELICAN-42" },
      { role: "assistant", text: "OK" },
    ]);
    expect(replay).toContain("User: Remember PELICAN-42\n\nAssistant: OK");
    expect(replay.indexOf("User:")).toBeLessThan(replay.indexOf("Assistant:"));
  });

  it("is empty when nothing was said", () => {
    expect(conversationReplay([])).toBe("");
    expect(conversationReplay([{ role: "assistant", text: "  " }])).toBe("");
  });

  it("drops the oldest exchanges first when it would be too long", () => {
    const replay = conversationReplay(
      [
        { role: "user", text: "stale ".repeat(20) },
        { role: "assistant", text: "newest" },
      ],
      30,
    );
    expect(replay).toContain("Assistant: newest");
    expect(replay).not.toContain("stale");
  });

  it("keeps the end of a single message longer than the limit", () => {
    const replay = conversationReplay([{ role: "user", text: `${"a".repeat(50)}END` }], 10);
    expect(replay).toContain("aaaaaaaEND");
    expect(replay).not.toContain("User:");
  });
});
