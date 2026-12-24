import { describe, expect, it, vi } from "vitest";
import type { ManagerTableRow } from "../db/queries";
import { handleMcpMessage, ToolError, type McpTool } from "./mcp";
import { buildOverview, findLeague } from "./overview";
import { isCronWindow, shouldRefresh } from "./refresh";
import { publicOrigin } from "./urls";

const server = { name: "t", title: "T", version: "1", instructions: "i" };
const tool = (run: McpTool["run"]): McpTool => ({
  name: "a",
  title: "A",
  description: "d",
  inputSchema: { type: "object" },
  run,
});
const call = (method: string, params?: unknown, tools: McpTool[] = []) =>
  handleMcpMessage({ jsonrpc: "2.0", id: 1, method, params }, server, tools) as Promise<any>;

describe("handleMcpMessage", () => {
  it("übernimmt bekannte Protokollversionen, sonst die neueste", async () => {
    expect((await call("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion).toBe("2025-06-18");
    expect((await call("initialize", { protocolVersion: "1999" })).result.protocolVersion).toBe("2025-11-25");
  });
  it("beantwortet Benachrichtigungen nicht", async () => {
    expect(await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, server, [])).toBeNull();
  });
  it("kennzeichnet alle Werkzeuge als nur lesend", async () => {
    const r = await call("tools/list", {}, [tool(async () => ({}))]);
    expect(r.result.tools[0].annotations.readOnlyHint).toBe(true);
  });
  it("liefert das Ergebnis als Text und strukturiert", async () => {
    const r = await call("tools/call", { name: "a" }, [tool(async () => ({ x: 1 }))]);
    expect(r.result.structuredContent).toEqual({ x: 1 });
    expect(JSON.parse(r.result.content[0].text)).toEqual({ x: 1 });
  });
  it("zeigt ToolError, verbirgt interne Fehler", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await call("tools/call", { name: "a" }, [tool(async () => { throw new ToolError("Hinweis"); })]);
    expect(a.result).toMatchObject({ isError: true, content: [{ text: "Hinweis" }] });
    const b = await call("tools/call", { name: "a" }, [tool(async () => { throw new Error("geheim"); })]);
    expect(b.result.isError).toBe(true);
    expect(JSON.stringify(b)).not.toContain("geheim");
    log.mockRestore();
  });
  it("meldet Unbekanntes und Ungültiges", async () => {
    expect((await call("foo")).error.code).toBe(-32601);
    expect((await call("tools/call", { name: "zzz" })).error.code).toBe(-32602);
    expect(((await handleMcpMessage([], server, [])) as any).error.code).toBe(-32600);
  });
});

const row = (o: Partial<ManagerTableRow>): ManagerTableRow =>
  ({ id: "x", name: "X", isMe: false, active: true, points: 0, total: 0, ...o }) as ManagerTableRow;

describe("buildOverview", () => {
  const base = {
    league: { id: "1", name: "L" },
    leagues: [{ id: "1", name: "L" }],
    collectedAt: null,
    refreshing: false,
    needsReconnect: false,
  };
  it("ordnet nach Punkten, teilt Plätze und lässt Inaktive weg", () => {
    const o = buildOverview({
      ...base,
      top: 2,
      rows: [
        row({ id: "a", name: "A", points: 10 }),
        row({ id: "b", name: "B", points: 30, isMe: true, teamValueDeltaPct: 0.01234, cash: 5.4 }),
        row({ id: "c", name: "C", points: 30 }),
        row({ id: "d", name: "D", points: 99, active: false }),
      ],
    });
    expect(o.anzahl_manager).toBe(3);
    expect(o.ich).toMatchObject({ platz: 1, platz_geteilt: 2, kaderwert_vortag_prozent: 1.23, konto: 5 });
    expect(o.tabelle.map((t) => [t.platz, t.name])).toEqual([[1, "B"], [1, "C"]]);
  });
  it("kommt ohne eigenen Manager aus", () => {
    expect(buildOverview({ ...base, top: 5, rows: [] })).toMatchObject({ ich: null, tabelle: [] });
  });
});

describe("findLeague", () => {
  const ls = [
    { id: "1", name: "Lux Liga 2" },
    { id: "2", name: "Lux Liga 3A" },
  ];
  it("findet per ID und eindeutigem Teilnamen, nicht bei Mehrdeutigkeit", () => {
    expect(findLeague(ls, "2")?.id).toBe("2");
    expect(findLeague(ls, "liga 3a")?.id).toBe("2");
    expect(findLeague(ls, "lux")).toBeNull();
    expect(findLeague(ls, "zzz")).toBeNull();
  });
});

describe("Hintergrund-Abruf", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  it("erneuert erst ab einer Stunde", () => {
    expect(shouldRefresh("2026-12-24T11:01:00Z", now)).toBe(false);
    expect(shouldRefresh("2026-12-24T11:00:00Z", now)).toBe(true);
    expect(shouldRefresh(null, now)).toBe(true);
  });
  it("pausiert während der nächtlichen Läufe", () => {
    expect(isCronWindow(Date.parse("2026-12-24T21:30:00Z"))).toBe(true);
    expect(isCronWindow(Date.parse("2026-12-24T22:35:00Z"))).toBe(true);
    expect(isCronWindow(Date.parse("2026-12-24T22:00:00Z"))).toBe(false);
    expect(shouldRefresh(null, Date.parse("2026-12-24T21:31:00Z"))).toBe(false);
  });
});

describe("publicOrigin", () => {
  it("nutzt die Proxy-Header", () => {
    expect(publicOrigin(new Headers({ "x-forwarded-host": "app.example", "x-forwarded-proto": "https" }))).toBe("https://app.example");
    expect(publicOrigin(new Headers({ host: "localhost:3000" }))).toBe("http://localhost:3000");
  });
});
