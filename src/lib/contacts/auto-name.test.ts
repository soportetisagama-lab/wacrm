import { describe, expect, it } from "vitest";
import { shouldAutoName } from "./auto-name";

describe("shouldAutoName", () => {
  it("keeps the name an advisor wrote", () => {
    expect(shouldAutoName({ name: "Juan Pérez - Minimarket" }, "juancho 🔥")).toBe(false);
  });
  it("fills a contact without a real name", () => {
    expect(shouldAutoName({ name: null }, "Juan")).toBe(true);
    expect(shouldAutoName({ name: "  " }, "Juan")).toBe(true);
    expect(shouldAutoName({ name: "51901115913" }, "Juan")).toBe(true);
    expect(shouldAutoName({ name: "PE.abc123", whatsapp_user_id: "PE.abc123" }, "Juan")).toBe(true);
  });
  it("does nothing without an incoming name or when it is the same", () => {
    expect(shouldAutoName({ name: null }, "")).toBe(false);
    expect(shouldAutoName({ name: "." }, ".")).toBe(false);
  });
});
