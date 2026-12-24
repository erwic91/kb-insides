import type { LeagueLite, ManagerTableRow } from "../db/queries";
import { tablePositions } from "../compute/tablePosition";

/**
 * Antwort des Connector-Werkzeugs `liga_uebersicht` (reine Transformation).
 * Feldnamen sind Teil der Schnittstelle zum iPhone-Widget — nicht umbenennen.
 */

export interface OverviewManager {
  platz: number | null;
  name: string;
  ich: boolean;
  punkte: number | null;
  gesamtwert: number | null;
  kaderwert: number | null;
  konto: number | null;
}

export interface LeagueOverview {
  liga: { id: string; name: string };
  /** Alle Ligen des Nutzers (für die Auswahl im Widget). */
  ligen: { id: string; name: string }[];
  /** Zeitpunkt des letzten Abrufs bei Kickbase (ISO) oder null. */
  stand: string | null;
  /** true = dieser Aufruf hat einen Abruf im Hintergrund gestartet. */
  aktualisierung_laeuft: boolean;
  /** true = Kickbase-Sitzung abgelaufen, der Nutzer muss neu verbinden. */
  kickbase_neu_verbinden: boolean;
  anzahl_manager: number;
  ich: {
    name: string;
    platz: number | null;
    /** So viele Manager teilen sich diesen Platz (1 = allein). */
    platz_geteilt: number;
    punkte: number | null;
    konto: number | null;
    /** true = exakter Kickbase-Wert, false = rekonstruiert. */
    konto_exakt: boolean;
    kaderwert: number | null;
    /** Veränderung zum Vortag in Prozent (1.5 = +1,5 %). */
    kaderwert_vortag_prozent: number | null;
    /** Summe der letzten Marktwert-Änderungen des Kaders in €. */
    momentum: number | null;
    maximalgebot: number | null;
    gesamtwert: number | null;
    spieler: number | null;
  } | null;
  tabelle: OverviewManager[];
}

const round = (n: number | null): number | null => (n == null ? null : Math.round(n));

export function buildOverview(opts: {
  league: Pick<LeagueLite, "id" | "name">;
  leagues: Pick<LeagueLite, "id" | "name">[];
  rows: ManagerTableRow[];
  top: number;
  collectedAt: string | null;
  refreshing: boolean;
  needsReconnect: boolean;
}): LeagueOverview {
  const positions = tablePositions(opts.rows);
  const active = opts.rows.filter((r) => r.active);
  const me = opts.rows.find((r) => r.isMe) ?? null;
  const myPos = me ? positions.get(me.id) ?? null : null;

  const table = [...active].sort(
    (a, b) =>
      (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity) ||
      (b.total ?? 0) - (a.total ?? 0) ||
      a.name.localeCompare(b.name),
  );

  return {
    liga: { id: opts.league.id, name: opts.league.name },
    ligen: opts.leagues.map((l) => ({ id: l.id, name: l.name })),
    stand: opts.collectedAt,
    aktualisierung_laeuft: opts.refreshing,
    kickbase_neu_verbinden: opts.needsReconnect,
    anzahl_manager: active.length,
    ich: me
      ? {
          name: me.name,
          platz: myPos,
          platz_geteilt:
            myPos == null ? 0 : [...positions.values()].filter((p) => p === myPos).length,
          punkte: round(me.points),
          konto: round(me.cash),
          konto_exakt: me.cashExact,
          kaderwert: round(me.teamValue),
          kaderwert_vortag_prozent:
            me.teamValueDeltaPct == null ? null : Math.round(me.teamValueDeltaPct * 10_000) / 100,
          momentum: round(me.squadMvGrowth),
          maximalgebot: round(me.maxBid),
          gesamtwert: round(me.total),
          spieler: me.squadSize,
        }
      : null,
    tabelle: table.slice(0, opts.top).map((r) => ({
      platz: positions.get(r.id) ?? null,
      name: r.name,
      ich: r.isMe,
      punkte: round(r.points),
      gesamtwert: round(r.total),
      kaderwert: round(r.teamValue),
      konto: round(r.cash),
    })),
  };
}

/** Liga per ID oder (Teil-)Name finden; mehrdeutig/unbekannt → null. */
export function findLeague<T extends { id: string; name: string }>(
  leagues: T[],
  wanted: string,
): T | null {
  const byId = leagues.find((l) => l.id === wanted);
  if (byId) return byId;
  const q = wanted.trim().toLowerCase();
  if (!q) return null;
  const exact = leagues.filter((l) => l.name.toLowerCase() === q);
  if (exact.length === 1) return exact[0]!;
  const partial = leagues.filter((l) => l.name.toLowerCase().includes(q));
  return partial.length === 1 ? partial[0]! : null;
}
