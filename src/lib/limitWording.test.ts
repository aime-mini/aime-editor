import { describe, expect, it } from "vitest";
import { usageLimitIn } from "./limitWording";

const NOW = 1_800_000_000_000;

describe("usageLimitIn", () => {
  it("knows Codex's usage-limit messages", () => {
    expect(
      usageLimitIn("You've hit your usage limit. Upgrade to Plus to continue using Codex.", NOW),
    ).toEqual({});
    expect(usageLimitIn("You've hit your usage limit for gpt-5. Switch to another model now.", NOW)).toEqual(
      {},
    );
  });

  it("knows Gemini's quota messages and the wait it names", () => {
    expect(usageLimitIn("You have exhausted your daily quota on this model.", NOW)).toEqual({});
    expect(
      usageLimitIn(
        "You have exhausted your capacity on this model. Your quota will reset after 3h20m1s.",
        NOW,
      ),
    ).toEqual({ resetsAt: NOW + (3 * 3600 + 20 * 60 + 1) * 1000 });
    expect(usageLimitIn("Your quota will reset after 18s.", NOW)).toEqual({ resetsAt: NOW + 18_000 });
  });

  it("leaves other errors alone", () => {
    expect(usageLimitIn("Connection refused", NOW)).toBeNull();
    expect(usageLimitIn("Your workspace is out of credits. Add credits to continue.", NOW)).toBeNull();
  });
});
