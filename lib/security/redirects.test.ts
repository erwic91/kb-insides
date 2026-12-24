import { describe, expect, it } from "vitest";
import { isTrustedConnectorRedirect, safeNextPath } from "./redirects";

describe("safeNextPath", () => {
  it("lässt interne Pfade samt Query durch", () => {
    expect(safeNextPath("/oauth/consent?authorization_id=abc")).toBe(
      "/oauth/consent?authorization_id=abc",
    );
  });
  it.each([null, undefined, "", "https://boese.example", "//boese.example", "/\\boese.example", "/\t/boese.example", "javascript:alert(1)"])(
    "fällt bei %j auf /connect zurück",
    (v) => expect(safeNextPath(v)).toBe("/connect"),
  );
  it("kann nach der Normalisierung nicht extern werden", () => {
    for (const v of ["/..//boese.example", "/.//boese.example", "/x/..//boese.example"]) {
      const out = safeNextPath(v);
      expect(new URL(out, "https://app.example").origin).toBe("https://app.example");
    }
  });
});

describe("isTrustedConnectorRedirect", () => {
  it("erlaubt nur Claude über https", () => {
    expect(isTrustedConnectorRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isTrustedConnectorRedirect("https://claude.com/api/mcp/auth_callback?code=1")).toBe(true);
  });
  it.each([
    "http://claude.ai/x",
    "https://claude.ai.boese.example/x",
    "https://boese.example/claude.ai",
    "https://claude.ai@boese.example/",
    "https://claude.ai:8443/",
    "claude://x",
    "",
    null,
  ])("blockiert %j", (v) => expect(isTrustedConnectorRedirect(v)).toBe(false));
});
