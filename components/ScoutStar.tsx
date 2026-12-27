"use client";

import { useEffect, useState, useTransition } from "react";
import { setScouted } from "../app/markt/actions";

/** ★-Schalter für die Scouting-Liste. Reagiert sofort, nimmt Fehler zurück. */
export default function ScoutStar({
  leagueId,
  playerId,
  on,
  className,
}: {
  leagueId: string;
  playerId: string;
  on: boolean;
  className?: string;
}) {
  const [active, setActive] = useState(on);
  const [failed, setFailed] = useState(false);
  const [pending, start] = useTransition();
  useEffect(() => setActive(on), [on]);

  const label = failed
    ? "Speichern fehlgeschlagen, bitte noch einmal tippen"
    : active
      ? "Von der Scouting-Liste entfernen"
      : "Auf die Scouting-Liste setzen";
  return (
    <button
      type="button"
      className={`scout-star${active ? " on" : ""}${className ? ` ${className}` : ""}`}
      aria-pressed={active}
      aria-label={label}
      title={label}
      disabled={pending}
      onClick={() => {
        const next = !active;
        setActive(next);
        setFailed(false);
        start(async () => {
          const res = await setScouted(leagueId, playerId, next).catch(() => ({ ok: false }));
          if (!res.ok) {
            setActive(!next);
            setFailed(true);
          }
        });
      }}
    >
      {active ? "★" : "☆"}
      {failed && <span className="scout-err">!</span>}
    </button>
  );
}
