import { describe, expect, it } from "vitest";
import { formatLimitReset } from "./usageLimit";

const at = (iso: string) => new Date(iso).getTime();

describe("when a usage limit frees up", () => {
  it("is the time alone when it is later today", () => {
    const said = formatLimitReset(at("2026-12-05T15:50:00"), at("2026-12-05T12:00:00"), "en-US");
    expect(said).toBe("3:50 PM");
  });

  it("names the day when it is not today", () => {
    const said = formatLimitReset(at("2026-12-07T09:00:00"), at("2026-12-05T12:00:00"), "en-US");
    expect(said).toBe("Mon 9:00 AM");
  });
});
