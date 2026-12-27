"use client";

import { useState } from "react";
import Link from "next/link";
import type { MarketListing } from "../lib/db/queries";
import type { BidAdvice } from "../lib/compute/bidadvisor";
import type { BidSuggestion } from "../lib/compute/bidSuggestion";
import { eur, eurFull, dayTime } from "../lib/format";
import ScoutStar from "./ScoutStar";

/** Preis vs. Marktwert in Prozent (Overpay-Indikator). */
function priceVsMv(price: number | null, mv: number | null): { text: string; cls: string } {
  if (price == null || mv == null || mv === 0) return { text: "—", cls: "muted" };
  const diff = (price - mv) / mv;
  const sign = diff > 0 ? "+" : "";
  const cls = diff > 0.02 ? "neg" : diff < -0.02 ? "pos" : "muted";
  return { text: `${sign}${(diff * 100).toFixed(0)} %`, cls };
}

/** Bid-Advisor-Zelle: „so hoch musst du bieten" je Angebot. */
function bidTip(a: BidAdvice | undefined): { text: string; cls: string; title?: string } {
  if (!a || a.verdict === "unknown") return { text: "—", cls: "muted" };
  switch (a.verdict) {
    case "free":
      return { text: "freie Bahn", cls: "up", title: "Kein Gegner kann über dem Mindestpreis mitbieten." };
    case "winnable":
      return {
        text: `≥ ${eur(a.mustBid)}`,
        cls: "linklike",
        title: `Stärkster Gegner: ${a.topRivalName} bis ${eur(a.topRivalMaxBid)}. Biete mehr, um sicher zu gewinnen.`,
      };
    case "contested":
      return {
        text: `${a.topRivalName} bis ${eur(a.topRivalMaxBid)}`,
        cls: "down",
        title: "Dieser Gegner kann dich überbieten.",
      };
    case "tooExpensive":
      return { text: "über deinem Limit", cls: "muted" };
    default:
      return { text: "—", cls: "muted" };
  }
}

/** „bis So., 27.12., 18:40" — ohne gelieferte Restzeit der Beginn des Angebots. */
function runtime(l: MarketListing): string {
  return l.end ? `bis ${dayTime(l.end)}` : `seit ${dayTime(l.start)}`;
}

/** Gebotsvorschlag (knapp/sicher) plus Hinweis auf den stärksten Gegner. */
function BidCell({ s, a }: { s: BidSuggestion | undefined; a: BidAdvice | undefined }) {
  const tip = bidTip(a);
  if (!s || a?.verdict === "free" || a?.verdict === "tooExpensive") {
    return (
      <span className={tip.cls} title={tip.title}>
        {tip.text}
      </span>
    );
  }
  const line = (label: string, amount: number, ok: boolean) => (
    <span className={ok ? undefined : "muted"} title={ok ? undefined : "Über deinem Maximalgebot"}>
      <span className="bid-k">{label}</span> {eur(amount)}
      {ok ? "" : " (über Limit)"}
    </span>
  );
  return (
    <span className="bid-cell">
      {line("knapp", s.close, s.closeAffordable)}
      {s.safe > s.close && line("sicher", s.safe, s.safeAffordable)}
      <span className={`sm ${tip.cls}`} title={tip.title}>
        {s.beatsAll ? "schlägt jeden Gegner" : `Gegner max. ${eur(a?.topRivalMaxBid)}`}
      </span>
    </span>
  );
}

export default function MarketRadar({
  listings,
  advice,
  suggestions,
  scouted,
  showBids,
  leagueId,
}: {
  listings: MarketListing[];
  advice: Record<string, BidAdvice>;
  suggestions: Record<string, BidSuggestion>;
  /** Spieler-IDs der eigenen Scouting-Liste. */
  scouted: string[];
  showBids: boolean;
  leagueId: string;
}) {
  const favs = new Set(scouted);
  const [onlyFavs, setOnlyFavs] = useState(false);

  const rows = onlyFavs ? listings.filter((l) => favs.has(l.playerId)) : listings;

  return (
    <>
      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 20, alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={onlyFavs}
              onChange={(e) => setOnlyFavs(e.target.checked)}
            />
            Nur Scouting-Liste
          </label>
        </div>
        <p className="note" style={{ marginTop: 10, marginBottom: 0 }}>
          {showBids
            ? "Gebotsvorschlag aus den bisherigen Käufen dieser Liga bei ähnlichem Marktwert: „Knapp“ hätte bei etwa jedem zweiten Kauf gereicht, „sicher“ bei etwa 7 von 10. Unterlegene Gebote zeigt Kickbase nicht, es bleibt eine Schätzung. Ohne Vorschlag gibt es noch zu wenig Käufe."
            : "Der Gebotsvorschlag erscheint, sobald Start-Budget und Reset gesetzt sind."}
        </p>
      </div>

      <div className="table-wrap desktop-only">
        <table className="data market-table">
          <thead>
            <tr>
              <th className="l" style={{ width: 34 }} />
              <th className="l">Spieler</th>
              <th className="l">Pos</th>
              <th>Marktwert</th>
              <th>Preis</th>
              <th>vs. MV</th>
              {showBids && <th className="l">Gebotsvorschlag</th>}
              <th className="l">Anbieter</th>
              <th className="l">Laufzeit</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((l) => {
              const cmp = priceVsMv(l.price, l.marketValue);
              const isFav = favs.has(l.playerId);
              return (
                <tr key={`${l.playerId}:${l.start}`}>
                  <td className="l">
                    <ScoutStar leagueId={leagueId} playerId={l.playerId} on={isFav} />
                  </td>
                  <td className="l">
                    <Link href={`/player/${l.playerId}?league=${encodeURIComponent(leagueId)}`}>
                      {l.playerName}
                    </Link>
                  </td>
                  <td className="l muted">{l.position ?? "—"}</td>
                  <td title={eurFull(l.marketValue)}>{eur(l.marketValue)}</td>
                  <td title={eurFull(l.price)}>{eur(l.price)}</td>
                  <td className={cmp.cls}>{cmp.text}</td>
                  {showBids && (
                    <td className="l">
                      <BidCell s={suggestions[l.playerId]} a={advice[l.playerId]} />
                    </td>
                  )}
                  <td className="l">{l.offeredByName ?? "Kickbase"}</td>
                  <td className="l muted">{runtime(l)}</td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={showBids ? 9 : 8} className="l muted" style={{ padding: 24 }}>
                  {onlyFavs
                    ? "Niemand von deiner Scouting-Liste ist am Markt."
                    : "Aktuell niemand am Markt (oder Collector noch nicht gelaufen)."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Kartenansicht (nur Telefon) — dieselben Daten ohne Seitwärts-Scroll. */}
      <ul className="data-cards mobile-only">
        {rows.map((l) => {
          const cmp = priceVsMv(l.price, l.marketValue);
          const isFav = favs.has(l.playerId);
          return (
            <li key={`${l.playerId}:${l.start}`} className="dc-card">
              <div className="dc-head">
                <ScoutStar leagueId={leagueId} playerId={l.playerId} on={isFav} />
                <Link
                  href={`/player/${l.playerId}?league=${encodeURIComponent(leagueId)}`}
                  className="dc-title linklike"
                >
                  {l.playerName}
                </Link>
                <span className="dc-tag">{l.position ?? "—"}</span>
              </div>
              <div className="dc-kv">
                <div>
                  <span className="dc-k">Marktwert</span>
                  <span className="dc-v" title={eurFull(l.marketValue)}>{eur(l.marketValue)}</span>
                </div>
                <div>
                  <span className="dc-k">Preis</span>
                  <span className="dc-v" title={eurFull(l.price)}>{eur(l.price)}</span>
                </div>
                <div>
                  <span className="dc-k">vs. MV</span>
                  <span className={`dc-v ${cmp.cls}`}>{cmp.text}</span>
                </div>
              </div>
              {showBids && (
                <div className="dc-kv one">
                  <div>
                    <span className="dc-k">Gebotsvorschlag</span>
                    <span className="dc-v">
                      <BidCell s={suggestions[l.playerId]} a={advice[l.playerId]} />
                    </span>
                  </div>
                </div>
              )}
              <div className="dc-foot">
                <span>{l.offeredByName ?? "Kickbase"}</span>
                <span className="muted">{runtime(l)}</span>
              </div>
            </li>
          );
        })}
        {rows.length === 0 && (
          <li className="muted" style={{ padding: 8 }}>
            {onlyFavs
              ? "Niemand von deiner Scouting-Liste ist am Markt."
              : "Aktuell niemand am Markt (oder Collector noch nicht gelaufen)."}
          </li>
        )}
      </ul>
    </>
  );
}
