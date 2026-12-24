/**
 * PostgREST begrenzt unbeschränkte `select()`-Abfragen standardmäßig auf 1000
 * Zeilen. Ligagroße Tabellen (transfers, manager_tv_daily) sprengen das über
 * eine Saison und würden sonst STILL abgeschnitten — z. B. wären ab dem 1001.
 * Transfer die Konto-Rekonstruktionen aller Manager schlicht falsch. Dieser
 * Helper blättert per `.range()` durch alle Seiten.
 *
 * WICHTIG: Die übergebene Query MUSS stabil und EINDEUTIG sortiert sein (mit
 * einem eindeutigen Tiebreaker wie `id`), sonst können Seitengrenzen bei
 * gleichen Sortierwerten Zeilen überspringen oder doppeln.
 */
const PAGE_SIZE = 1000;
export async function fetchAllRows<T>(
  makeQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await makeQuery(from, from + PAGE_SIZE - 1);
    if (error || !data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return all;
}
