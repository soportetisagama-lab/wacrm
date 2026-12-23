import { LIST_PAGE_SIZE, type FetchAllPagesResult } from "./fetch-all-pages";

/**
 * Reads a whole list ordered by id, each page starting after the last id of
 * the previous one. Unlike an offset, the database doesn't rebuild the rows
 * already read (with their contact and tags) just to skip them, and a list
 * that fits in one page costs one request. `fetchPage` must order by id, keep
 * only ids greater than `afterId` (when not null) and limit to `pageSize`.
 * Rows already read are returned on failure.
 */
export async function fetchAllById<T extends { id: string }, E>(
  fetchPage: (
    afterId: string | null,
    pageSize: number,
  ) => PromiseLike<{ data: T[] | null; error: E | null }>,
  options: { pageSize?: number; isCancelled?: () => boolean } = {},
): Promise<FetchAllPagesResult<T, E>> {
  const { pageSize = LIST_PAGE_SIZE, isCancelled } = options;
  const rows: T[] = [];

  for (;;) {
    if (isCancelled?.()) return { rows, error: null, complete: false };
    const afterId = rows.length > 0 ? rows[rows.length - 1].id : null;
    const { data, error } = await fetchPage(afterId, pageSize);
    if (error) return { rows, error, complete: false };
    rows.push(...(data ?? []));
    if (!data || data.length < pageSize) return { rows, error: null, complete: true };
  }
}
