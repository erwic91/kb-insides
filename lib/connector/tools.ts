import { getLeagues, getManagerTable, resolveLeague } from "../db/queries";
import { getLeagueLastCollected } from "../db/ingest";
import { getConnectionState, getOwnBudgetUpdatedAt } from "../db/connections";
import { refreshOwnBudget, runCollectForUser } from "../ingest/collect";
import { buildOverview, findLeague } from "./overview";
import { claimRefresh, shouldRefresh } from "./refresh";
import { ToolError, type McpTool } from "./mcp";

const DEFAULT_TOP = 5;
const MAX_TOP = 20;

/**
 * Werkzeuge des Connectors für EINEN angemeldeten Nutzer. Muss innerhalb von
 * `runWithSupabaseClient` laufen, damit alle Lesezugriffe seine Rechte haben.
 * `runLater` startet Arbeit nach der Antwort (next/server `after`).
 */
export function connectorTools(
  userId: string,
  runLater: (job: () => Promise<void>) => void,
): McpTool[] {
  return [
    {
      name: "meine_ligen",
      title: "Meine Ligen",
      description: "Listet die in Ligamonitor aktiven Kickbase-Ligen des Nutzers (ID und Name).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        const leagues = await getLeagues();
        return { ligen: leagues.map((l) => ({ id: l.id, name: l.name })) };
      },
    },
    {
      name: "liga_uebersicht",
      title: "Liga-Übersicht",
      description:
        "Kennzahlen des Nutzers in einer Kickbase-Liga (Tabellenplatz, Punkte, Konto, Kaderwert, Momentum, Maximalgebot) " +
        "und die Spitze der Tabelle. Ist der Stand älter als eine Stunde, liefert der Aufruf die vorhandenen Werte und " +
        "Ligamonitor holt im Hintergrund neue (dauert etwa eine Minute). In Kickbase wird nie etwas verändert.",
      inputSchema: {
        type: "object",
        properties: {
          liga: {
            type: "string",
            description: "Liga-ID oder eindeutiger Teil des Namens. Ohne Angabe: Standard-Liga.",
          },
          top: {
            type: "integer",
            minimum: 1,
            maximum: MAX_TOP,
            description: `Zeilen der Tabelle (Standard ${DEFAULT_TOP}).`,
          },
        },
        additionalProperties: false,
      },
      async run(args) {
        const leagues = await getLeagues();
        if (leagues.length === 0) {
          throw new ToolError("In Ligamonitor ist keine Liga aktiv. Bitte dort unter „Verbindung“ eine Liga aktivieren.");
        }
        const wanted = typeof args.liga === "string" ? args.liga.trim() : "";
        const league = wanted ? findLeague(leagues, wanted) : await resolveLeague();
        if (!league) {
          throw new ToolError(
            `Liga nicht eindeutig gefunden. Verfügbar: ${leagues.map((l) => `${l.name} (${l.id})`).join(", ")}`,
          );
        }
        const top =
          typeof args.top === "number" && Number.isFinite(args.top)
            ? Math.min(MAX_TOP, Math.max(1, Math.trunc(args.top)))
            : DEFAULT_TOP;

        const now = Date.now();
        const [table, collected, budgetAt, connection] = await Promise.all([
          getManagerTable(league),
          getLeagueLastCollected([league.id]),
          getOwnBudgetUpdatedAt(userId, league.id),
          getConnectionState(userId),
        ]);
        const collectedAt = collected.get(league.id) ?? null;
        const needsReconnect = connection == null || connection.status !== "active";

        let refreshing = false;
        if (!needsReconnect) {
          const { day } = table;
          if (shouldRefresh(collectedAt, now)) {
            refreshing = await claimRefresh(league.id, now);
          }
          if (refreshing) {
            runLater(async () => {
              const results = await runCollectForUser(userId, league.id);
              const problem = results.find((r) => r.error || r.budgetError);
              if (problem) console.error("[connector] Abruf:", problem.error ?? problem.budgetError);
            });
          } else if (
            // Hat ein anderes Mitglied die Liga aktualisiert, ist nur das eigene
            // Konto noch alt — dafür genügt ein einzelner Aufruf.
            day != null &&
            !shouldRefresh(collectedAt, now) &&
            shouldRefresh(budgetAt, now) &&
            (await claimRefresh(`${league.id}:${userId}`, now))
          ) {
            refreshing = true;
            runLater(async () => {
              try {
                await refreshOwnBudget(userId, league.id, day);
              } catch (e) {
                console.error("[connector] Kontostand:", (e as Error).message);
              }
            });
          }
        }

        return buildOverview({
          league,
          leagues,
          rows: table.rows,
          top,
          collectedAt,
          refreshing,
          needsReconnect,
        });
      },
    },
  ];
}
