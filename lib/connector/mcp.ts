/**
 * Minimaler, zustandsloser MCP-Server (Streamable HTTP, JSON-Antworten). Nur
 * Werkzeuge, keine Sitzungen, kein Streaming — mehr braucht der Connector nicht.
 * Spezifikation: https://modelcontextprotocol.io/specification
 */

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Liefert das Ergebnis-Objekt; ein ToolError wird dem Modell als Text gezeigt. */
  run: (args: Record<string, unknown>) => Promise<object>;
}

/** Fehler mit einer für den Nutzer gedachten Meldung. */
export class ToolError extends Error {}

type Id = string | number | null;
const ok = (id: Id, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
const fail = (id: Id, code: number, message: string) => ({
  jsonrpc: "2.0" as const,
  id,
  error: { code, message },
});

/** Verarbeitet eine JSON-RPC-Nachricht. null = Benachrichtigung (HTTP 202). */
export async function handleMcpMessage(
  message: unknown,
  server: { name: string; title: string; version: string; instructions: string },
  tools: McpTool[],
): Promise<ReturnType<typeof ok> | ReturnType<typeof fail> | null> {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return fail(null, -32600, "Invalid Request");
  }
  const msg = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const hasId = typeof msg.id === "string" || typeof msg.id === "number";
  const id = hasId ? (msg.id as Id) : null;
  if (msg.jsonrpc !== "2.0") return fail(id, -32600, "Invalid Request");
  // Antworten des Clients und Benachrichtigungen brauchen keine Antwort.
  if (typeof msg.method !== "string") {
    return "result" in msg || "error" in msg ? null : fail(id, -32600, "Invalid Request");
  }
  if (!hasId) return null;

  const params = (
    typeof msg.params === "object" && msg.params !== null ? msg.params : {}
  ) as Record<string, unknown>;

  switch (msg.method) {
    case "initialize": {
      const wanted = params.protocolVersion;
      const protocolVersion =
        typeof wanted === "string" && PROTOCOL_VERSIONS.includes(wanted)
          ? wanted
          : PROTOCOL_VERSIONS[0]!;
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: server.name, title: server.title, version: server.version },
        instructions: server.instructions,
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, {
        tools: tools.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            title: t.title,
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        })),
      });
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return fail(id, -32602, "Unknown tool");
      const args =
        typeof params.arguments === "object" &&
        params.arguments !== null &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await tool.run(args);
        return ok(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        });
      } catch (e) {
        if (!(e instanceof ToolError)) console.error(`[mcp] ${tool.name}:`, e);
        // Interne Fehlertexte nicht nach außen geben.
        const text =
          e instanceof ToolError ? e.message : "Ligamonitor konnte die Daten gerade nicht laden.";
        return ok(id, { content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return fail(id, -32601, "Method not found");
  }
}
