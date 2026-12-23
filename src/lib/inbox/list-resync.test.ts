import { describe, expect, it } from "vitest";
import { FULL_RELOAD_EVERY_MS, changesSince, latestUpdate } from "./list-resync";

const T = Date.parse("2026-12-23T14:00:00.000Z");
const state = { fullReadAt: T, latestUpdatedAt: T };

describe("changesSince", () => {
  it("asks only for changes, with an overlap, after a recent full read", () => {
    expect(changesSince(state, { canLoseChats: false, now: T + 60_000 })).toBe(
      "2026-12-23T13:58:00.000Z",
    );
  });

  it("reads everything the first time", () => {
    expect(changesSince(null, { canLoseChats: false, now: T })).toBeNull();
  });

  it("reads everything again once the full read is old", () => {
    expect(
      changesSince(state, { canLoseChats: false, now: T + FULL_RELOAD_EVERY_MS }),
    ).toBeNull();
  });

  it("always reads everything for someone who can lose chats", () => {
    expect(changesSince(state, { canLoseChats: true, now: T + 1 })).toBeNull();
  });
});

describe("latestUpdate", () => {
  it("takes the latest and never goes back", () => {
    const rows = [
      { updated_at: "2026-12-23T14:00:00.000Z" },
      { updated_at: null },
      { updated_at: "2026-12-23T13:00:00.000Z" },
    ];
    expect(latestUpdate(rows)).toBe(T);
    expect(latestUpdate(rows, T + 5)).toBe(T + 5);
    expect(latestUpdate([], 7)).toBe(7);
  });
});
