import { describe, it, expect } from "vitest";
import { buildReturnEvents, forecastReturn, type ReturnEvent } from "./returnForecast";

const DAY = 86_400_000;
const T0 = Date.parse("2026-10-01T12:00:00Z");
const iso = (d: number) => new Date(T0 + d * DAY).toISOString();
const at = (d: number) => T0 + d * DAY;

describe("buildReturnEvents", () => {
  it("Angebot ohne Käufer wartet ab seinem Beginn und endet mit dem nächsten Angebot", () => {
    const ev = buildReturnEvents(
      [
        { playerId: "a", start: iso(0), live: false },
        { playerId: "a", start: iso(12), live: true },
      ],
      [],
    );
    expect(ev).toEqual([{ playerId: "a", kind: "unsold", at: at(0), returnedAt: at(12) }]);
  });

  it("gekaufter Spieler wartet erst ab seinem Verkauf", () => {
    const ev = buildReturnEvents(
      [{ playerId: "a", start: iso(0), live: false }],
      [
        { playerId: "a", direction: "buy", ts: iso(1.3) },
        { playerId: "a", direction: "sell", ts: iso(20) },
      ],
    );
    expect(ev).toEqual([{ playerId: "a", kind: "sold", at: at(20), returnedAt: null }]);
  });

  it("Verkauf an einen anderen Manager zählt nicht", () => {
    const ev = buildReturnEvents(
      [],
      [
        { playerId: "a", direction: "sell", ts: iso(5) },
        { playerId: "a", direction: "buy", ts: iso(5) },
      ],
    );
    expect(ev).toEqual([]);
  });
});

describe("forecastReturn", () => {
  const history = (kind: ReturnEvent["kind"], n: number): ReturnEvent[] =>
    Array.from({ length: n }, (_, i) => ({
      playerId: `h${i}`,
      kind,
      at: at(25),
      returnedAt: at(25 + 10 + i), // Abstände 10 … 10+n−1 Tage
    }));
  const open = (kind: ReturnEvent["kind"]): ReturnEvent => ({
    playerId: "x",
    kind,
    at: at(44),
    returnedAt: null,
  });

  it("ohne Ereignis in dieser Runde gibt es keine Prognose", () => {
    expect(forecastReturn("x", [], { now: at(45), roundStart: at(0) })).toBeNull();
  });

  it("nennt früh in der Runde nur den frühesten Termin", () => {
    const f = forecastReturn("x", [...history("sold", 11), open("sold")], {
      now: at(45),
      roundStart: at(20),
    })!;
    expect(f.earliest).toBe(iso(44 + 7.9));
    expect(f.likelyBy).toBeNull();
    expect(f.typical).toBeNull();
  });

  it("nennt nach einem Verkauf typischen und späten Termin", () => {
    const f = forecastReturn("x", [...history("sold", 11), open("sold")], {
      now: at(45),
      roundStart: at(0),
    })!;
    expect(f.typical).toBe(iso(44 + 15));
    expect(f.likelyBy).toBe(iso(44 + 19));
  });

  it("nennt nach einem Angebot ohne Käufer keinen typischen Termin", () => {
    const f = forecastReturn("x", [...history("unsold", 11), open("unsold")], {
      now: at(45),
      roundStart: at(0),
    })!;
    expect(f.typical).toBeNull();
    expect(f.likelyBy).toBe(iso(44 + 19));
  });

  it("braucht mindestens 10 Rückkehrer derselben Art", () => {
    const f = forecastReturn("x", [...history("unsold", 11), ...history("sold", 9), open("sold")], {
      now: at(45),
      roundStart: at(0),
    })!;
    expect(f.likelyBy).toBeNull();
  });
});
