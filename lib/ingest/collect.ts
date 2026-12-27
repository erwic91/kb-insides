import { ensureToken, ensureOwnUserId, ensureConnectionToken } from "../kickbase/session";
import {
  fetchRanking,
  fetchAllTransfers,
  fetchLeaguesSelection,
  fetchMarket,
  fetchMeBudget,
  fetchManagerDashboard,
  fetchManagerSquad,
  fetchPlayerMarketValue,
} from "../kickbase/endpoints";
import { meBudgetBalance } from "../kickbase/schemas";
import { politeDelay } from "../kickbase/http";
import { parseLeagueIds } from "../env";
import { parseRanking } from "./ranking";
import { parseTransfers, type TransferRow } from "./transfers";
import { mvDayAt } from "../compute/mvDay";
import { parseLeaguesSelection } from "./leaguesSelection";
import { parseMarket } from "./market";
import { reconstructCash } from "../compute/reconstruct";
import { START_BUDGET } from "../compute/constants";
import {
  upsertLeague,
  upsertLeagues,
  upsertManagers,
  upsertManagerSnapshots,
  upsertBaseSnapshots,
  getLeagueLastCollected,
  upsertTransfers,
  upsertPlayers,
  upsertMarketLog,
  closeEndedListings,
  upsertPlayerMv,
  upsertCalibration,
  markIsMe,
  getLeagueMoneyBasis,
  replaceSquadPlayers,
  upsertPlayerMvDaily,
  getBuyTransfersMissingMvLeague,
  getLatestTransferTsByManager,
  getMvDailyValues,
  updateTransferMvAtTime,
  getSquadPlayerIds,
  getMvDailyDatesByPlayer,
  getKbManagerId,
  type SquadPlayerRow,
  type PlayerMvDailyRow,
} from "../db/ingest";
import {
  getCollectionTargets,
  getUserLeagues,
  upsertUserBudget,
  reconcileLeagueAccess,
} from "../db/connections";
import type { PlayerRow } from "./market";
import { syncExternalInjuries } from "./externalNews";
import { syncKickbaseScouting } from "./scouting";
import { syncMarketPool } from "./marketPool";
import { syncLineupProb } from "./lineupProb";
import { snapshotManagerMetrics } from "./managerMetrics";

const SQUAD_POS: Record<number, string> = { 1: "TW", 2: "ABW", 3: "MF", 4: "ANG" };
const posLabel = (pos: number | null | undefined): string | null =>
  pos == null ? null : (SQUAD_POS[pos] ?? String(pos));

/**
 * Collector. Multi-User (Phase 3): iteriert über die aktiven Kickbase-
 * Verbindungen (`kb_connections`), sammelt jede aktive Liga GENAU EINMAL
 * (Dedupe) liga-weit und zieht je Verbindung zusätzlich den exakten eigenen
 * Kontostand (/me/budget) nach `user_budget` (nutzer-privat).
 *
 * Fällt auf den alten env-basierten Single-User-Pfad zurück, solange es keine
 * Verbindungen gibt (Übergangsphase). Siehe docs/MULTI_USER_DESIGN.md §8.
 */

export interface LeagueIngestResult {
  leagueId: string;
  name?: string;
  day?: number | null;
  managers?: number;
  snapshots?: number;
  transfers?: number;
  market?: number;
  calibrationDelta?: number | null;
  error?: string;
  /** /me/budget konnte nicht aktualisiert werden → exaktes Konto bleibt stale. */
  budgetError?: string;
  /** Stille Pro-Manager-Fehler (squad/dashboard/transfer), max. 5. */
  warnings?: string[];
}

// ---------- Liga-weite Sammlung (geteilt von allen Pfaden) ----------

/**
 * Sammelt eine Liga liga-weit: Ranking → Transfers/Squad je Manager → Markt.
 * KEINE nutzer-privaten Daten (kein /me/budget, keine Kalibrierung, kein is_me).
 * Fehler bleiben auf die Liga isoliert (`error` im Ergebnis).
 */
async function collectLeagueWide(
  leagueId: string,
  token: string,
  opts: { recordDailyTv?: boolean; fullTransfers?: boolean } = {},
): Promise<LeagueIngestResult> {
  try {
    // M2 — Ranking.
    const ranking = await fetchRanking(leagueId, { token });
    const rows = parseRanking(ranking, leagueId);
    // `ts` = zuletzt gesehen (nicht nur Anlage-Zeitpunkt): so bleibt „neuester
    // Spieltag nach ts" auch beim nächsten Saisonwechsel richtig, wenn eine
    // bestehende Spieltags-Zeile (z. B. Tag 1 der Vorsaison) überschrieben wird.
    const seenAt = new Date().toISOString();
    for (const snap of rows.snapshots) snap.ts = seenAt;
    await upsertLeague(rows.league);
    await upsertManagers(rows.managers);
    const day = rows.snapshots[0]?.day ?? null;

    // Basis-Snapshots SOFORT schreiben (Timeout-Sicherheit) — bevor die teure
    // Pro-Manager-Schleife läuft. Ohne einen vorhandenen Live-Kaderwert mit dem
    // (veralteten) Ranking-Wert vom Spieltagsbeginn zu überschreiben.
    await upsertBaseSnapshots(rows.snapshots);
    await politeDelay();

    const snapById = new Map(rows.snapshots.map((s) => [s.manager_id, s]));
    const { trackingSince } = await getLeagueMoneyBasis(leagueId);
    // Inkrementell: pro Manager nur Transfers NACH dem jüngsten bereits
    // gespeicherten holen (statt die ganze Historie neu zu paginieren).
    const latestTransferTs = await getLatestTransferTsByManager(leagueId);

    let transferCount = 0;
    const squadPlayers: SquadPlayerRow[] = [];
    const squadPlayerMeta: PlayerRow[] = [];
    const warnings: string[] = [];
    const warn = (msg: string) => {
      if (warnings.length < 5) warnings.push(msg);
    };
    const hasTv = (n: number | null) => n != null && n > 0;

    for (const manager of rows.managers) {
      const snap = snapById.get(manager.id);
      if (snap) {
        try {
          const squad = await fetchManagerSquad(leagueId, manager.id, { token });
          snap.squad_size = squad.it.length;
          let sum = 0;
          for (const pl of squad.it) {
            sum += pl.mv ?? 0;
            if (pl.pi == null) continue;
            squadPlayers.push({
              league_id: leagueId,
              player_id: pl.pi,
              manager_id: manager.id,
              // Squad-Endpoint liefert keine Punkte → aus anderen Quellen (null hier).
              points: null,
              avg_points: null,
              market_value: pl.mv ?? null,
              position: posLabel(pl.pos),
              status: pl.st ?? null,
              lineup_status: pl.lst ?? null,
              lineup_order: pl.lo ?? null,
            });
            squadPlayerMeta.push({
              id: pl.pi,
              name: pl.pn ?? null,
              team: pl.tid ?? null,
              position: posLabel(pl.pos),
            });
          }
          if (hasTv(sum)) snap.team_value = sum;
          // Erfolgreich geladener, LEERER Kader (z. B. direkt nach einem Liga-
          // Reset): Kaderwert ist 0 € — nicht „unbekannt". Kickbase liefert dann
          // im Ranking null, was den Manager sonst als inaktiv erscheinen ließ.
          else if (squad.it.length === 0) snap.team_value = 0;
        } catch (e) {
          warn(`squad ${manager.id}: ${(e as Error).message}`);
        }
        await politeDelay();

        // Dashboard nur als Fallback, wenn der Kader keinen Kaderwert lieferte.
        // (`prft` dort ist KEINE Prämie, sondern eine Gewinn-/Verlust-Kennzahl —
        // an Live-Daten geprüft; die Kontoregel braucht es nicht.)
        if (!hasTv(snap.team_value)) {
          try {
            const dash = await fetchManagerDashboard(leagueId, manager.id, { token });
            if (hasTv(dash.tv ?? null)) snap.team_value = dash.tv ?? null;
            snap.points = snap.points ?? dash.tp ?? null;
          } catch (e) {
            warn(`dashboard ${manager.id}: ${(e as Error).message}`);
          }
          await politeDelay();
        }
      }

      try {
        // Normal inkrementell: ab dem jüngsten bekannten Transfer dieses Managers
        // (sonst ab Tracking-Start). Beim Voll-Backfill (fullTransfers) dagegen
        // IMMER ab Tracking-Start — so wird die gesamte Historie seit dem Reset
        // nachgeladen (für neu verbundene Ligen).
        const since = opts.fullTransfers
          ? trackingSince
          : latestTransferTs.get(manager.id) ?? trackingSince;
        const tr = await fetchAllTransfers(leagueId, manager.id, { token, since });
        const transferRows = parseTransfers(tr, leagueId, manager.id);
        await upsertTransfers(transferRows);
        transferCount += transferRows.length;
      } catch (e) {
        warn(`transfer ${manager.id}: ${(e as Error).message}`);
      }
      await politeDelay();
    }

    // Angereicherte Snapshots + Kaderbestand.
    await upsertManagerSnapshots(rows.snapshots);
    if (squadPlayerMeta.length > 0) await upsertPlayers(squadPlayerMeta);
    await replaceSquadPlayers(leagueId, squadPlayers);

    // Täglicher Kaderwert je Manager (für den „Veränderung zum Vortag"-Trend).
    // NUR im nächtlichen Cron schreiben (läuft nach dem täglichen Kickbase-MV-
    // Update). Ein manueller Refresh am Vormittag würde den heutigen Tageseimer
    // sonst mit dem Marktwert-Stand von GESTERN (vor dem Update) befüllen — das
    // erzeugt ein irreführendes „0 %" gegenüber dem gestrigen Abend-Snapshot.
    if (opts.recordDailyTv) {
      const snapDate = new Date().toISOString().slice(0, 10);
      // Tages-Snapshot der Manager-Kennzahlen (Kaderwert + rekonstruiertes Konto
      // + Punkte) → Basis für die sortier-reaktiven Platzierungs-Pfeile. Liest die
      // gerade geschriebenen manager_snapshots und rekonstruiert das Konto
      // (manager-neutral, identisch zu getManagerTable ohne „eigenen exakten"-Fall).
      await snapshotManagerMetrics(leagueId);

      // Täglicher Marktwert je Kaderspieler → „Entwicklung seit gestern" für
      // ALLE Manager (nicht nur den eigenen Kader). Kein zusätzlicher API-Call:
      // die Marktwerte stammen aus den bereits geholten Kadern.
      const mvDaily: PlayerMvDailyRow[] = squadPlayers
        .filter((p) => p.market_value != null)
        .map((p) => ({
          league_id: leagueId,
          player_id: p.player_id,
          snap_date: snapDate,
          market_value: p.market_value as number,
        }));
      if (mvDaily.length > 0) await upsertPlayerMvDaily(mvDaily);
    }
    await politeDelay();

    // M6 — Markt.
    let marketCount = 0;
    try {
      const market = await fetchMarket(leagueId, { token });
      const observedAt = new Date().toISOString();
      const parsed = parseMarket(market, leagueId, observedAt);
      await upsertPlayers(parsed.players);
      await upsertMarketLog(parsed.marketLog);
      await closeEndedListings(leagueId, observedAt);
      await upsertPlayerMv(parsed.playerMv);
      marketCount = parsed.marketLog.length;
    } catch (e) {
      // Markt-Fehler isolieren, aber sichtbar machen.
      warn(`markt: ${(e as Error).message}`);
    }

    return {
      leagueId,
      name: rows.league.name,
      day,
      managers: rows.managers.length,
      snapshots: rows.snapshots.length,
      transfers: transferCount,
      market: marketCount,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  } catch (e) {
    return { leagueId, error: (e as Error).message };
  }
}

const EPOCH_DAY_MS = 86_400_000;

/**
 * Backfill des Marktwerts zum Kaufzeitpunkt (Overpay-Basis) für die eigenen
 * Käufe eines Managers. Gedeckelt (cap) und pro Spieler gecacht — eine
 * MV-Kurve je Spieler pro Lauf. Läuft best-effort; Fehler werden ignoriert.
 */
async function backfillOverpay(
  leagueId: string,
  token: string,
  cap = 40,
): Promise<void> {
  // Liga-weit (alle Manager), jüngste Käufe zuerst — Basis fürs Panik-Barometer.
  const open = await getBuyTransfersMissingMvLeague(leagueId, 200);
  if (open.length === 0) return;

  // Erst die eigenen Tageswerte nutzen (kein Kickbase-Aufruf), die Kurve nur für
  // den Rest holen.
  const daily = await getMvDailyValues(
    leagueId,
    open.map((t) => ({ playerId: t.player_id, day: mvDayAt(t.ts) })),
  );
  const missing: typeof open = [];
  for (const t of open) {
    const mv = daily.get(`${t.player_id}:${mvDayAt(t.ts)}`);
    if (mv != null) await updateTransferMvAtTime(leagueId, t.id, mv);
    else if (missing.length < cap) missing.push(t);
  }

  const curves = new Map<string, { d: number; mv: number }[]>();
  for (const t of missing) {
    if (!curves.has(t.player_id)) {
      try {
        const raw = await fetchPlayerMarketValue(leagueId, t.player_id, "365", { token });
        const pts = (raw.it ?? [])
          .filter((p) => p.dt != null && p.mv != null)
          .map((p) => ({ d: p.dt as number, mv: p.mv as number }))
          .sort((a, b) => a.d - b.d);
        curves.set(t.player_id, pts);
      } catch {
        curves.set(t.player_id, []);
      }
      await politeDelay();
    }
    const pts = curves.get(t.player_id) ?? [];
    if (pts.length === 0) continue;
    const targetDay = Date.parse(mvDayAt(t.ts)) / EPOCH_DAY_MS;
    let mv: number | null = null;
    for (const p of pts) {
      if (p.d <= targetDay) mv = p.mv;
      else break;
    }
    if (mv == null) mv = pts[0]!.mv; // Kauf vor dem ersten Kurvenpunkt → frühester MW
    await updateTransferMvAtTime(leagueId, t.id, mv);
  }
}

/**
 * Füllt Lücken in player_mv_daily aus der echten Kickbase-Marktwert-Kurve.
 * Hintergrund: player_mv_daily bekommt nur dann eine Zeile für einen Spieler,
 * wenn er in der jeweiligen Nacht bereits im Kader war. Frisch geholte Spieler
 * (z. B. gerade gekauft) haben deshalb Löcher in der Tageshistorie — und die
 * „Entwicklung seit gestern" verglich dann zwei NICHT benachbarte Tage (ein
 * Mehr-Tages-Sprung, der wie ein riesiger Tagesgewinn aussah).
 *
 * Wir prüfen je Spieler, ob die letzten `lookback` Tage lückenlos vorliegen; nur
 * für Spieler MIT Lücke holen wir die 365-Tage-Kurve (ein Call je Spieler,
 * gedeckelt per `cap`) und schreiben die jüngsten Tagespunkte nach. Im
 * eingeschwungenen Zustand (keine neuen Käufe) sind es 0 Calls.
 */
async function backfillMvDailyGaps(
  leagueId: string,
  token: string,
  playerIds: string[],
  opts: { cap?: number; lookback?: number } = {},
): Promise<number> {
  const cap = opts.cap ?? 60;
  const lookback = opts.lookback ?? 16;
  const uniq = [...new Set(playerIds)];
  if (uniq.length === 0) return 0;

  // Erwartete Kalendertage (heute − 1 … heute − lookback): „heute" wird ggf.
  // erst nachts geschrieben, daher ab gestern prüfen.
  const today = Date.now();
  const expected: string[] = [];
  for (let k = 1; k <= lookback; k++) {
    expected.push(new Date(today - k * EPOCH_DAY_MS).toISOString().slice(0, 10));
  }
  const sinceIso = expected[expected.length - 1]!;
  const have = await getMvDailyDatesByPlayer(leagueId, uniq, sinceIso);

  // Lücken-Kandidaten: irgendeiner der letzten 3 Tage fehlt (reicht, um „seit
  // gestern"/„vorgestern" korrekt zu machen) — und wir haben überhaupt Daten.
  const recent = expected.slice(0, 3);
  const candidates = uniq.filter((pid) => {
    const set = have.get(pid);
    return recent.some((d) => !set?.has(d));
  });
  if (candidates.length === 0) return 0;

  const rows: PlayerMvDailyRow[] = [];
  for (const pid of candidates.slice(0, cap)) {
    try {
      const raw = await fetchPlayerMarketValue(leagueId, pid, "365", { token });
      const pts = (raw.it ?? [])
        .filter((p) => p.dt != null && p.mv != null)
        .map((p) => ({ d: p.dt as number, mv: p.mv as number }))
        .sort((a, b) => a.d - b.d)
        .slice(-lookback);
      for (const p of pts) {
        rows.push({
          league_id: leagueId,
          player_id: pid,
          snap_date: new Date(p.d * EPOCH_DAY_MS).toISOString().slice(0, 10),
          market_value: p.mv,
        });
      }
    } catch {
      // einzelne Spieler dürfen scheitern (Rate-Limit o. Ä.).
    }
    await politeDelay();
  }
  if (rows.length > 0) await upsertPlayerMvDaily(rows);
  return rows.length;
}

/** Nutzer-privater exakter Kontostand (/me/budget) → user_budget. */
async function collectUserBudget(
  userId: string,
  leagueId: string,
  token: string,
  day: number,
): Promise<void> {
  const budget = await fetchMeBudget(leagueId, { token });
  const balance = meBudgetBalance(budget);
  // Kein Kontostand-Feld gefunden → NICHT den letzten guten Wert mit null
  // überschreiben; laut werfen, damit der Ausfall sichtbar wird.
  if (balance == null) {
    throw new Error(`/me/budget ohne Kontostand-Feld (Keys: ${Object.keys(budget).join(", ")})`);
  }
  await upsertUserBudget(userId, leagueId, day, balance);
}

// ---------- Multi-User-Einstieg ----------

export async function runCollect(): Promise<{ leagues: LeagueIngestResult[] }> {
  const targets = await getCollectionTargets();

  // Übergangsphase: keine Verbindungen → alter env-basierter Pfad.
  if (targets.length === 0) return runCollectLegacy();

  // Token je Nutzer nur einmal beschaffen (mehrere Ligen teilen ein Token).
  const userToken = new Map<string, string | null>();
  const tokenFor = async (userId: string): Promise<string | null> => {
    if (userToken.has(userId)) return userToken.get(userId)!;
    let t: string | null = null;
    try {
      t = await ensureConnectionToken(userId);
    } catch {
      t = null; // ensureConnectionToken markiert needs_reconnect
    }
    userToken.set(userId, t);
    return t;
  };

  // Ligen deduplizieren: je Liga ein (erstes gesundes) Token.
  const leagueToken = new Map<string, string>();
  const budgetTasks: { userId: string; kbUserId: string; leagueId: string; token: string }[] = [];
  for (const t of targets) {
    const token = await tokenFor(t.userId);
    if (!token) continue;
    if (!leagueToken.has(t.leagueId)) leagueToken.set(t.leagueId, token);
    budgetTasks.push({ userId: t.userId, kbUserId: t.kbUserId, leagueId: t.leagueId, token });
  }

  // Am längsten nicht gesammelte Liga zuerst: bricht der Lauf ab (Timeout),
  // trifft es beim nächsten Mal eine andere Liga statt immer dieselbe.
  const lastCollected = await getLeagueLastCollected([...leagueToken.keys()]);
  const ordered = [...leagueToken].sort(
    ([a], [b]) => (lastCollected.get(a) ?? "").localeCompare(lastCollected.get(b) ?? ""),
  );

  const leagues: LeagueIngestResult[] = [];
  const leagueDay = new Map<string, number | null>();
  for (const [leagueId, token] of ordered) {
    // Nächtlicher Cron → Tages-Snapshot des Kaderwerts schreiben.
    const r = await collectLeagueWide(leagueId, token, { recordDailyTv: true });
    leagueDay.set(leagueId, r.day ?? null);
    leagues.push(r);
    await politeDelay();
  }

  // Overpay-Backfill + Marktwert-Lücken-Backfill EINMAL je Liga (liga-weit).
  for (const [leagueId, token] of leagueToken) {
    try {
      await backfillOverpay(leagueId, token);
    } catch {
      // Overpay-Backfill best-effort.
    }
    try {
      const pids = await getSquadPlayerIds(leagueId);
      await backfillMvDailyGaps(leagueId, token, pids, { cap: 80, lookback: 16 });
    } catch {
      // MV-Lücken-Backfill best-effort.
    }
  }

  // Pro (Nutzer, Liga): exakter eigener Kontostand.
  for (const t of budgetTasks) {
    const day = leagueDay.get(t.leagueId);
    if (day == null) continue;
    try {
      await collectUserBudget(t.userId, t.leagueId, t.token, day);
    } catch {
      // /me/budget-Fehler pro Nutzer isolieren.
    }
    await politeDelay();
    await syncKickbaseScouting(t.userId, t.leagueId, t.token);
    await politeDelay();
  }

  // Externe Ausfälle (api-football) einmal pro Lauf, mit Freshness-Guard.
  try {
    await syncExternalInjuries();
  } catch {
    // externe News best-effort.
  }

  // Voll-Pool-Marktwert (Markt-Potenzial) — einmal pro Lauf, Freshness-Guard.
  const anyToken = [...leagueToken.values()][0];
  if (anyToken) {
    try {
      await syncMarketPool(anyToken);
    } catch {
      // Pool-Sync best-effort.
    }
    // Startelf-Wahrscheinlichkeit (prob) gestaffelt anreichern (stalest zuerst).
    try {
      await syncLineupProb(anyToken);
    } catch {
      // prob-Sync best-effort.
    }
  }

  return { leagues };
}

/**
 * Authentifizierter Refresh EINES Nutzers. Ohne `leagueId` werden alle aktiven
 * Ligen des Nutzers gesammelt, mit `leagueId` nur diese (sofern der Nutzer
 * Zugriff hat) — je Liga inkl. exaktem Kontostand.
 */
export async function runCollectForUser(
  userId: string,
  leagueId?: string,
  opts: { fullTransfers?: boolean } = {},
): Promise<LeagueIngestResult[]> {
  let token: string;
  try {
    token = await ensureConnectionToken(userId);
  } catch {
    return [{ leagueId: "", error: "Keine gültige Kickbase-Verbindung." }];
  }

  // Abgleich: in Kickbase verlassene Ligen aus league_access entfernen.
  try {
    const sel = await fetchLeaguesSelection({ token });
    const selIds = parseLeaguesSelection(sel).map((l) => l.id);
    if (selIds.length > 0) await reconcileLeagueAccess(userId, selIds);
  } catch {
    // best-effort — Abgleich darf den Sammel-Lauf nicht verhindern.
  }

  const leagues = await getUserLeagues(userId);
  if (leagues.length === 0) return [{ leagueId: "", error: "Keine aktive Liga." }];

  const targets = leagueId ? leagues.filter((l) => l.leagueId === leagueId) : leagues;
  if (targets.length === 0) return [{ leagueId: leagueId ?? "", error: "Liga nicht aktiv." }];

  const results: LeagueIngestResult[] = [];
  for (const l of targets) {
    const r = await collectLeagueWide(l.leagueId, token, { fullTransfers: opts.fullTransfers });
    if (r.day != null) {
      try {
        await collectUserBudget(userId, l.leagueId, token, r.day);
      } catch (e) {
        // Exaktes Konto konnte nicht aktualisiert werden — sichtbar machen,
        // statt stillschweigend den alten Wert stehen zu lassen.
        r.budgetError = (e as Error).message;
      }
    }
    await syncKickbaseScouting(userId, l.leagueId, token);
    // Marktwert-Tageshistorie des EIGENEN Kaders lückenlos machen (frisch geholte
    // Spieler haben sonst Löcher → falsche „Entwicklung seit gestern"). Nur der
    // eigene Kader (~15 Spieler) und nur bei echter Lücke → im Normalfall 0
    // Zusatz-Calls, „Aktualisieren" bleibt schnell.
    try {
      const mgrId = await getKbManagerId(userId, l.leagueId);
      if (mgrId) {
        const pids = await getSquadPlayerIds(l.leagueId, mgrId);
        await backfillMvDailyGaps(l.leagueId, token, pids, { cap: 25, lookback: 16 });
      }
    } catch {
      // MV-Lücken-Backfill best-effort.
    }
    results.push(r);
    await politeDelay();
  }

  // Bewusst NICHT im manuellen Refresh: Overpay-Backfill (bis zu 40 Kurven-
  // Calls), Voll-Pool-Sync (18 Team-Calls) und externe Ausfälle. Diese liefern
  // Hintergrund-Kennzahlen (Panik-Barometer, Markt-Potenzial, News) in täglicher
  // Kadenz und laufen im nächtlichen Cron — so bleibt „Aktualisieren" schnell
  // (Ranking, Kader, neue Transfers, Kontostand).

  return results;
}

/** Nur den exakten eigenen Kontostand holen (ein Kickbase-Aufruf). */
export async function refreshOwnBudget(userId: string, leagueId: string, day: number): Promise<void> {
  const token = await ensureConnectionToken(userId);
  await collectUserBudget(userId, leagueId, token, day);
}

/** Gezielter liga-weiter Lauf (CRON_SECRET-Pfad, env-Token, ohne Kontostand). */
export async function runCollectLeague(leagueId: string): Promise<LeagueIngestResult> {
  const token = await ensureToken();
  return collectLeagueWide(leagueId, token);
}

// ---------- Legacy: env-basierter Single-User-Pfad (Übergang) ----------

/**
 * Ermittelt alle einzusammelnden Ligen: /selection (alle Ligen des Nutzers,
 * wird zugleich in `leagues` upgesertet) vereint mit KICKBASE_LEAGUE_IDS.
 */
export async function discoverLeagues(token: string): Promise<string[]> {
  let discovered: string[] = [];
  try {
    const selection = await fetchLeaguesSelection({ token });
    const parsed = parseLeaguesSelection(selection);
    await upsertLeagues(parsed);
    discovered = parsed.map((l) => l.id);
    await politeDelay();
  } catch {
    // /selection nicht kritisch — Fallback ist KICKBASE_LEAGUE_IDS.
  }
  const configured = parseLeagueIds();
  return [...new Set([...discovered, ...configured])];
}

async function runCollectLegacy(): Promise<{ leagues: LeagueIngestResult[] }> {
  const token = await ensureToken();
  const ownId = await ensureOwnUserId();

  const leagueIds = await discoverLeagues(token);
  if (leagueIds.length === 0) {
    throw new Error(
      "Keine Ligen zum Einsammeln: /selection lieferte nichts und KICKBASE_LEAGUE_IDS ist leer.",
    );
  }

  const leagues: LeagueIngestResult[] = [];
  for (const leagueId of leagueIds) {
    // Legacy-Pfad ist der env-basierte Cron → Tages-Snapshot schreiben.
    const r = await collectLeagueWide(leagueId, token, { recordDailyTv: true });
    // Legacy: is_me + eigene Kalibrierung (env-Operator).
    if (!r.error && ownId) {
      try {
        await legacyOwnCalibration(leagueId, token, ownId, r.day ?? null);
      } catch {
        // isolieren
      }
    }
    leagues.push(r);
  }
  return { leagues };
}

/** Legacy §8 — env-Operator: exaktes /me/budget + Kalibrierung (Single-User). */
async function legacyOwnCalibration(
  leagueId: string,
  token: string,
  ownId: string,
  day: number | null,
): Promise<void> {
  await markIsMe(leagueId, ownId);
  if (day == null) return;
  const { startBudget, trackingSince } = await getLeagueMoneyBasis(leagueId);
  const budget = await fetchMeBudget(leagueId, { token });
  const myActual = meBudgetBalance(budget);
  if (myActual == null) return;

  const tr = await fetchAllTransfers(leagueId, ownId, { token, since: trackingSince });
  const ownTransfers: TransferRow[] = parseTransfers(tr, leagueId, ownId);
  const myReconstructed = reconstructCash(ownTransfers, {
    startBudget: startBudget ?? START_BUDGET,
  });
  await upsertCalibration({
    league_id: leagueId,
    day,
    my_reconstructed: myReconstructed,
    my_actual: myActual,
    delta: myReconstructed - myActual,
  });
}
