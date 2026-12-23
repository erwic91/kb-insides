import { describe, it, expect } from "vitest";
import { currentSnapshotRows, normalizeEmptySquad } from "./currentSnapshots";

describe("currentSnapshotRows", () => {
  const reset = "2026-12-22T19:04:00Z";
  const rows = [
    { id: "eric", ts: "2026-12-23T14:33:04Z", team_value: null, points: null, squad_size: 0 },
    { id: "carlo", ts: "2026-12-23T14:33:04Z", team_value: null, points: null, squad_size: 0 },
    // Ehemaliges Mitglied (Lalux-Reset): alte Zeile desselben Spieltags.
    { id: "kenan", ts: "2026-12-21T22:50:18Z", team_value: 134_754_669, points: 10956, squad_size: 0 },
  ];

  it("blendet Manager aus, die nicht mehr im aktuellen Ranking stehen", () => {
    expect(currentSnapshotRows(rows, reset).map((r) => r.id)).toEqual(["eric", "carlo"]);
    expect(currentSnapshotRows(rows, null).map((r) => r.id)).toEqual(["eric", "carlo"]);
  });

  it("Zeilen vor dem Reset fallen weg, auch wenn sie zeitlich nah sind", () => {
    const r = [
      { id: "a", ts: "2026-12-22T19:30:00Z" },
      { id: "b", ts: "2026-12-22T18:00:00Z" },
    ];
    expect(currentSnapshotRows(r, reset).map((x) => x.id)).toEqual(["a"]);
  });

  it("ohne Daten nach dem Reset bleibt alles stehen", () => {
    const r = [{ id: "a", ts: "2026-12-21T22:50:00Z" }];
    expect(currentSnapshotRows(r, reset)).toHaveLength(1);
  });

  it("normaler Lauf: alle Manager mit gleichem ts bleiben", () => {
    const r = [
      { id: "a", ts: "2026-11-01T21:30:00Z" },
      { id: "b", ts: "2026-11-01T21:30:00Z" },
      { id: "c", ts: null },
    ];
    expect(currentSnapshotRows(r, "2026-08-01T00:00:00Z")).toHaveLength(3);
  });
});

describe("normalizeEmptySquad", () => {
  it("leerer Kader nach Reset → 0 € Kaderwert, 0 Punkte", () => {
    expect(normalizeEmptySquad({ team_value: null, points: null, squad_size: 0 })).toEqual({
      teamValue: 0,
      points: 0,
    });
  });
  it("unbekannter Kader bleibt unbekannt", () => {
    expect(normalizeEmptySquad({ team_value: null, points: null, squad_size: null })).toEqual({
      teamValue: null,
      points: null,
    });
  });
  it("schon gekauft, noch keine Punkte (Liga 3A, Alain) → Punkte 0", () => {
    expect(normalizeEmptySquad({ team_value: 25_659_224, points: null, squad_size: 1 })).toEqual({
      teamValue: 25_659_224,
      points: 0,
    });
  });
  it("vorhandene Werte bleiben unverändert", () => {
    expect(normalizeEmptySquad({ team_value: 5, points: 120, squad_size: 3 })).toEqual({
      teamValue: 5,
      points: 120,
    });
  });
});
