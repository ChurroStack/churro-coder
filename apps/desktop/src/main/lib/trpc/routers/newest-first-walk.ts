/**
 * Walk a time-ordered history NEWEST-FIRST in fixed-size pages and stop at the first row for
 * which `decide` returns a decisive (non-undefined) answer.
 *
 * Used by `chats.getPendingPlanApprovals`, which polls every 5 s per open plan-mode sub-chat and
 * used to load + JSON.parse the sub-chat's ENTIRE history each tick. The answer there only ever
 * depends on the newest decisive message, so paging from the end gives the identical result at a
 * fraction of the memory/CPU (typically one 25-row page).
 *
 * @param fetchPage returns up to `pageSize` rows strictly older than `beforeIdx` (null = from the
 *                  newest row), ordered newest-first. A short page means the history is exhausted.
 * @param decide    per-row decision: a value = decisive, `undefined` = keep walking.
 * @param fallback  result when no row is decisive.
 */
export function walkNewestFirst<Row extends { idx: number }, Result>(
  fetchPage: (beforeIdx: number | null, pageSize: number) => Row[],
  decide: (row: Row) => Result | undefined,
  fallback: Result,
  pageSize = 25
): Result {
  let beforeIdx: number | null = null;
  for (;;) {
    const rows = fetchPage(beforeIdx, pageSize);
    if (rows.length === 0) return fallback;
    for (const row of rows) {
      const decision = decide(row);
      if (decision !== undefined) return decision;
    }
    if (rows.length < pageSize) return fallback;
    beforeIdx = rows[rows.length - 1].idx;
  }
}
