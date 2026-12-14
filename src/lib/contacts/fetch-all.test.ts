import { describe, expect, it } from "vitest";
import { fetchAllRows } from "./fetch-all";

// A fake table that behaves like PostgREST: a range returns at most `cap` rows.
const table = (n: number, cap = 1000) => {
  const rows = Array.from({ length: n }, (_, i) => i);
  const calls: [number, number][] = [];
  const page = async (from: number, to: number) => {
    calls.push([from, to]);
    return { data: rows.slice(from, Math.min(to + 1, from + cap)), error: null };
  };
  return { page, calls };
};

describe("fetchAllRows", () => {
  it("returns every row past the 1000-row cap (the 1,087-contact case)", async () => {
    const t = table(1087);
    const rows = await fetchAllRows(t.page);
    expect(rows).toHaveLength(1087);
    expect(rows[1086]).toBe(1086);
    expect(t.calls).toEqual([[0, 999], [1000, 1999]]);
  });

  it("asks once more when the table is an exact multiple of the page", async () => {
    const t = table(2000);
    expect(await fetchAllRows(t.page)).toHaveLength(2000);
    expect(t.calls).toHaveLength(3);
  });

  it("handles an empty table and null data", async () => {
    expect(await fetchAllRows(async () => ({ data: null, error: null }))).toEqual([]);
  });

  it("throws the query error instead of returning a partial list", async () => {
    const boom = new Error("rls");
    await expect(fetchAllRows(async () => ({ data: null, error: boom }))).rejects.toBe(boom);
  });
});
