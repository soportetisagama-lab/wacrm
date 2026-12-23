import { describe, expect, it, vi } from "vitest";
import { fetchAllById } from "./fetch-all-by-id";

const all = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
const page = (rows: { id: string }[]) => async (after: string | null, size: number) => ({
  data: rows.filter((r) => after === null || r.id > after).slice(0, size),
  error: null,
});

describe("fetchAllById", () => {
  it("reads every row, each page after the last id", async () => {
    const fetchPage = vi.fn(page(all));
    const res = await fetchAllById(fetchPage, { pageSize: 2 });
    expect(res).toEqual({ rows: all, error: null, complete: true });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([null, "b", "d"]);
  });

  it("asks once when the list fits in one page", async () => {
    const fetchPage = vi.fn(page(all));
    await fetchAllById(fetchPage, { pageSize: 10 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("ends when the last page is exactly full", async () => {
    const res = await fetchAllById(page(all.slice(0, 4)), { pageSize: 2 });
    expect(res.rows).toHaveLength(4);
    expect(res.complete).toBe(true);
  });

  it("keeps what it read when a page fails", async () => {
    const res = await fetchAllById(
      async (after) => (after ? { data: null, error: "x" } : { data: all.slice(0, 2), error: null }),
      { pageSize: 2 },
    );
    expect(res).toEqual({ rows: all.slice(0, 2), error: "x", complete: false });
  });

  it("stops when cancelled", async () => {
    let cancelled = false;
    const res = await fetchAllById(
      async () => {
        cancelled = true;
        return { data: all.slice(0, 2), error: null };
      },
      { pageSize: 2, isCancelled: () => cancelled },
    );
    expect(res.complete).toBe(false);
  });
});
