import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.resetModules();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
});

describe("drafts", () => {
  it("keeps each chat's text apart, and each user's", async () => {
    const { getDraft, setDraft } = await import("./drafts");
    setDraft("u1", "a", "hola Ana");
    expect(getDraft("u1", "a")).toBe("hola Ana");
    expect(getDraft("u1", "b")).toBe("");
    expect(getDraft("u2", "a")).toBe("");
  });
  it("survives a reload and is gone once sent", async () => {
    const first = await import("./drafts");
    first.setDraft("u1", "a", "pendiente");
    vi.resetModules();
    const second = await import("./drafts");
    expect(second.getDraft("u1", "a")).toBe("pendiente");
    second.setDraft("u1", "a", "");
    vi.resetModules();
    expect((await import("./drafts")).getDraft("u1", "a")).toBe("");
  });
  it("drops the oldest past the limit", async () => {
    const { getDraft, setDraft } = await import("./drafts");
    for (let i = 0; i <= 200; i++) setDraft("u1", `c${i}`, "x");
    expect(getDraft("u1", "c0")).toBe("");
    expect(getDraft("u1", "c200")).toBe("x");
  });
  it("works with damaged storage", async () => {
    store.set("wacrm:borradores:u1", "{mal");
    const { getDraft } = await import("./drafts");
    expect(getDraft("u1", "a")).toBe("");
  });
});
