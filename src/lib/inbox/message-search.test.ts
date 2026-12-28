import { describe, expect, it } from "vitest";
import { highlightParts, matchesSearch, messageSearchFilters, searchPatterns, snippetParts } from "./message-search";

describe("searchPatterns", () => {
  it("ignores accents and capitals", () => {
    const [p] = searchPatterns("GÓNDOLA");
    expect(new RegExp(p, "iu").test("quiero una gondola")).toBe(true);
    expect(new RegExp(p, "iu").test("quiero una Góndola")).toBe(true);
  });
  it("takes one pattern per word and treats symbols as text", () => {
    expect(searchPatterns("  dos   palabras ")).toHaveLength(2);
    const [p] = searchPatterns("(1.50)");
    expect(new RegExp(p, "iu").test("mide (1.50) m")).toBe(true);
    expect(new RegExp(p, "iu").test("mide (1x50) m")).toBe(false);
  });
});

describe("snippetParts", () => {
  it("cuts around the match and marks it", () => {
    const parts = snippetParts(
      { content_text: `${"texto de relleno ".repeat(10)}necesito una góndola central`, transcript: null },
      "gondola",
    );
    expect(parts[0].text.startsWith("…")).toBe(true);
    expect(parts.filter((p) => p.match).map((p) => p.text)).toEqual(["góndola"]);
  });
  it("uses the transcript when the match is in the audio", () => {
    const parts = snippetParts({ content_text: null, transcript: "quiero racks" }, "racks");
    expect(parts.some((p) => p.match && p.text === "racks")).toBe(true);
  });
});

describe("messageSearchFilters", () => {
  it("quotes what the user types so it can't change the filter", () => {
    expect(messageSearchFilters('x",id')).toEqual([
      'content_text.imatch."x\\",[iíìïî]d",transcript.imatch."x\\",[iíìïî]d"',
    ]);
  });
});

describe("names in the chat list", () => {
  it("finds and marks the name whatever its accents", () => {
    expect(matchesSearch("Lucía Romero", "lucia")).toBe(true);
    expect(matchesSearch("Pedro Tello", "lucia")).toBe(false);
    expect(highlightParts("ortegavivarlucia94", "lucia")).toEqual([
      { text: "ortegavivar", match: false },
      { text: "lucia", match: true },
      { text: "94", match: false },
    ]);
  });
});
