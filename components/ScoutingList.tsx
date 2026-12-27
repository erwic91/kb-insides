"use client";

import { useEffect } from "react";
import Link from "next/link";
import type { ScoutingEntry } from "../lib/db/queries";
import { importLocalFavorites } from "../app/markt/actions";
import { dayTime, weekday } from "../lib/format";
import InfoDot from "./InfoDot";
import ScoutStar from "./ScoutStar";

const LOCAL_KEY = "kbinsides:favorites";

const INFO =
  "Deine gemerkten Spieler in dieser Liga, auf allen Geräten gleich. „Frühestens“ beruht auf dem kürzesten Abstand, der je gemessen wurde. „Meist bis“ erscheint, wenn die Runde fünf Wochen läuft und genug Spieler zurückgekehrt sind.";

function statusOf(e: ScoutingEntry): { main: string; sub?: string; hot?: boolean } {
  if (e.listing) {
    return {
      main: e.listing.end ? `am Markt bis ${dayTime(e.listing.end)}` : "jetzt am Markt",
      sub: e.listing.offeredByName ? `von ${e.listing.offeredByName}` : undefined,
      hot: true,
    };
  }
  if (e.holder) return { main: `im Kader von ${e.holder.managerName}` };
  const f = e.forecast;
  if (!f) return { main: "kann jederzeit kommen", sub: "seit dem Reset noch nicht am Markt" };

  const now = Date.now();
  const origin =
    f.kind === "sold" ? `verkauft ${weekday(f.since)}` : `zuletzt am Markt ${weekday(f.since)}`;
  const main =
    Date.parse(f.earliest) > now
      ? `frühestens ${weekday(f.earliest)}`
      : "kann jederzeit kommen";
  const more = [
    f.typical ? `typisch um ${weekday(f.typical)}` : null,
    f.likelyBy && Date.parse(f.likelyBy) > now ? `meist bis ${weekday(f.likelyBy)}` : null,
  ].filter(Boolean);
  return { main, sub: [...more, origin].join(" · ") };
}

export default function ScoutingList({
  entries,
  leagueId,
}: {
  entries: ScoutingEntry[];
  leagueId: string;
}) {
  // Früher lagen die Sterne nur in diesem Browser: einmalig ins Konto übernehmen.
  useEffect(() => {
    let ids: unknown;
    try {
      ids = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "null");
    } catch {
      return;
    }
    if (!Array.isArray(ids) || ids.length === 0) return;
    importLocalFavorites(ids.map(String))
      .then((r) => {
        if (r.ok) localStorage.removeItem(LOCAL_KEY);
      })
      .catch(() => {
        /* beim nächsten Öffnen erneut */
      });
  }, []);

  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-head">
        <h3>
          Scouting-Liste
          <InfoDot text={INFO} />
        </h3>
        <span className="count">{entries.length}</span>
      </div>
      <div>
        {entries.map((e) => {
          const s = statusOf(e);
          return (
            <div className="mrow scout-row" key={e.playerId}>
              <ScoutStar leagueId={leagueId} playerId={e.playerId} on />
              <span className="scout-name">
                <span className="pos-chip">{e.position ?? "—"}</span>
                <Link
                  href={`/player/${e.playerId}?league=${encodeURIComponent(leagueId)}`}
                  className="nm linklike"
                >
                  {e.playerName}
                </Link>
              </span>
              <span className="scout-status" suppressHydrationWarning>
                <span className={s.hot ? "scout-hot" : undefined}>{s.main}</span>
                {s.sub && <span className="muted sm">{s.sub}</span>}
              </span>
            </div>
          );
        })}
        {entries.length === 0 && (
          <div className="mrow muted">
            Noch niemand gemerkt. Tippe auf ☆ in der Marktliste oder auf einer Spielerkarte.
          </div>
        )}
      </div>
    </div>
  );
}
