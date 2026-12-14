// PostgREST (Supabase) caps every select at 1000 rows unless asked for a range. A list that must
// hold EVERY row (the deal form's contact picker) silently lost everything after row 1000: with
// 1,087 contacts ordered by name, the last 87 could never be put in a pipeline. Page until a short page.
export type PageResult<T> = { data: T[] | null; error: unknown };

export async function fetchAllRows<T>(
  page: (from: number, to: number) => PromiseLike<PageResult<T>>,
  size = 1000,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += size) {
    const { data, error } = await page(from, from + size - 1);
    if (error) throw error;
    const got = data ?? [];
    rows.push(...got);
    if (got.length < size) return rows;
  }
}
