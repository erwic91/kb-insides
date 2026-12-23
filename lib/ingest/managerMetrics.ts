import { getServiceClient } from "../db/client";
import { reconstructCash, dropRevertedTransfers } from "../compute/reconstruct";
import { loginBonusSinceReset } from "../compute/loginBonus";
import { buildIncomeModel } from "../compute/income";
import { currentSnapshotRows, normalizeEmptySquad } from "../compute/currentSnapshots";
import type { Direction } from "./transfers";

/**
 * Täglicher Snapshot der Manager-Kennzahlen (Kaderwert, rekonstruiertes Konto,
 * Punkte) nach manager_tv_daily — Grundlage für die sortier-reaktiven
 * Platzierungs-Pfeile (Rang der sortierten Spalte vs. Vortag). Läuft im
 * nächtlichen Cron (recordDailyTv). Rekonstruktion identisch zu getManagerTable
 * (Startbudget − Käufe + Verkäufe + Login-Bonus + Korrekturen + Spieltagsbonus),
 * aber ohne den „eigenen exakten"-Sonderfall — der Snapshot ist manager-neutral.
 */
export async function snapshotManagerMetrics(leagueId: string): Promise<void> {
  const supabase = getServiceClient();

  const { data: lg } = await supabase
    .from("leagues")
    .select("start_budget, tracking_since, game_mode")
    .eq("id", leagueId)
    .maybeSingle();
  const startBudget = (lg?.start_budget as number) ?? 0;
  const trackingSince = (lg?.tracking_since as string | null) ?? null;
  const gameMode = (lg?.game_mode as number | null) ?? null;
  const sinceMs = trackingSince ? Date.parse(trackingSince) : null;

  // Jüngster Spieltag → Kaderwert & Punkte je Manager. Nach Snapshot-Zeit (ts),
  // NICHT nach Spieltagsnummer: nach dem Saisonwechsel ist MAX(day) der veraltete
  // Vorsaison-Tag 34 — das hat den Verlauf wochenlang auf einem Wert eingefroren.
  const { data: dayRow } = await supabase
    .from("manager_snapshots")
    .select("day")
    .eq("league_id", leagueId)
    .order("ts", { ascending: false })
    .limit(1)
    .maybeSingle();
  const day = dayRow?.day as number | null | undefined;
  if (day == null) return;
  const { data: rawSnaps } = await supabase
    .from("manager_snapshots")
    .select("manager_id, team_value, points, squad_size, ts")
    .eq("league_id", leagueId)
    .eq("day", day);
  if (!rawSnaps || rawSnaps.length === 0) return;
  // Nur aktuelle Mitglieder (ehemalige nach einem Reset raus); leerer Kader = 0 €.
  const snaps = currentSnapshotRows(rawSnaps, trackingSince).map((s) => {
    const n = normalizeEmptySquad(s);
    return { ...s, team_value: n.teamValue, points: n.points };
  });
  if (snaps.length === 0) return;

  // Transfers je Manager (owner = Käufer bei buy, sonst Verkäufer). Paginiert —
  // sonst kappt PostgREST bei 1000 Zeilen und die Rekonstruktion wird falsch.
  const byMgr = new Map<
    string,
    { player: string; direction: Direction; price: number; ts: string | null }[]
  >();
  const trs: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 1000) {
    const { data: page } = await supabase
      .from("transfers")
      .select("from_manager, to_manager, direction, price, ts, id, player_id")
      .eq("league_id", leagueId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (!page || page.length === 0) break;
    trs.push(...page);
    if (page.length < 1000) break;
  }
  for (const t of trs) {
    const direction = ((t.direction as Direction) ?? "buy") as Direction;
    const owner = direction === "buy" ? (t.to_manager as string | null) : (t.from_manager as string | null);
    if (!owner) continue;
    const arr = byMgr.get(owner) ?? [];
    arr.push({
      player: (t.player_id as string) ?? "",
      direction,
      price: (t.price as number) ?? 0,
      ts: (t.ts as string | null) ?? null,
    });
    byMgr.set(owner, arr);
  }
  // Rückgängig gemachte Transfers (doppelte Aktion ohne Gegenbuchung) entfernen.
  for (const [mid, list] of byMgr) byMgr.set(mid, dropRevertedTransfers(list, (t) => t));

  const adjSum = new Map<string, number>();
  const { data: adj } = await supabase.from("adjustments").select("manager_id, amount").eq("league_id", leagueId);
  for (const a of adj ?? []) {
    const mid = a.manager_id as string;
    adjSum.set(mid, (adjSum.get(mid) ?? 0) + ((a.amount as number) ?? 0));
  }
  const loginBonus = loginBonusSinceReset(trackingSince, Date.now());
  const income = buildIncomeModel({ startBudget, loginBonus, gameMode });
  const snapDate = new Date().toISOString().slice(0, 10);

  const rows = snaps.map((s) => {
    const mid = s.manager_id as string;
    const tv = (s.team_value as number) ?? null;
    let cash: number | null = null;
    if (startBudget > 0) {
      const all = byMgr.get(mid) ?? [];
      const filtered = sinceMs != null ? all.filter((t) => t.ts != null && Date.parse(t.ts) >= sinceMs) : all;
      // Prämien nach der verifizierten Kickbase-Regel (identisch zum Read-Layer):
      // Login-Bonus + 1.000 € je Saisonpunkt (Manager-Modus) + Korrekturen.
      const prizes = income.prizesFor({
        buys: 0,
        sells: 0,
        points: (s.points as number | null) ?? null,
        adjustment: adjSum.get(mid) ?? 0,
      });
      cash = reconstructCash(filtered, { startBudget, prizes });
    }
    return {
      league_id: leagueId,
      manager_id: mid,
      snap_date: snapDate,
      team_value: tv,
      cash,
      points: (s.points as number) ?? null,
    };
  });

  await supabase
    .from("manager_tv_daily")
    .upsert(rows, { onConflict: "league_id,manager_id,snap_date" });
}
