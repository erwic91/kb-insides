import { describe, it, expect } from "vitest";
import { mvDayAt } from "./mvDay";

describe("mvDayAt", () => {
  it("tagsüber gilt der Wert vom Vorabend", () => {
    expect(mvDayAt("2026-12-10T12:00:00Z")).toBe("2026-12-09");
  });

  it("ab 22 Uhr deutscher Zeit gilt der neue Wert (Winterzeit)", () => {
    expect(mvDayAt("2026-12-10T20:59:59Z")).toBe("2026-12-09");
    expect(mvDayAt("2026-12-10T21:00:00Z")).toBe("2026-12-10");
  });

  it("ab 22 Uhr deutscher Zeit gilt der neue Wert (Sommerzeit)", () => {
    expect(mvDayAt("2026-08-10T19:59:59Z")).toBe("2026-08-09");
    expect(mvDayAt("2026-08-10T20:00:00Z")).toBe("2026-08-10");
  });

  it("kurz nach Mitternacht deutscher Zeit gilt der Wert vom Abend davor", () => {
    expect(mvDayAt("2026-12-10T23:30:00Z")).toBe("2026-12-10");
    expect(mvDayAt("2027-01-01T00:30:00Z")).toBe("2026-12-31");
  });
});
