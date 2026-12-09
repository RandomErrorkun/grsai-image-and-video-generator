import { describe, expect, it } from "vitest";
import {
  formatProxySummary,
  normalizeProxyConfig,
  normalizeProxyHost,
  normalizeProxyPort,
  normalizeProxyProtocol,
  shouldProxyScope,
} from "./proxy";

describe("proxy config helpers", () => {
  it("normalizes protocol, host and port safely", () => {
    expect(normalizeProxyProtocol("SOCKS5H")).toBe("socks5h");
    expect(normalizeProxyProtocol("ftp")).toBe("http");
    expect(normalizeProxyHost("  http://127.0.0.1/  ")).toBe("127.0.0.1");
    expect(normalizeProxyPort(0)).toBe(1);
    expect(normalizeProxyPort(70000)).toBe(65535);
    expect(normalizeProxyPort("7890")).toBe(7890);
    expect(normalizeProxyPort("abc")).toBe(7890);
  });

  it("masks credentials in summary and evaluates 3-tier scope routing", () => {
    const scoped = normalizeProxyConfig({
      enabled: true,
      allTraffic: false,
      forGrsaiApi: false,
      forGrsaiSite: true,
      forCustomLlm: false,
      forModels: true,
      protocol: "socks5h",
      host: "127.0.0.1",
      port: 10808,
      username: "alice",
      password: "super-secret-password",
    });
    const summary = formatProxySummary(scoped);
    expect(summary).toBe("socks5h://alice:***@127.0.0.1:10808 (2/4)");
    expect(summary).not.toContain("super-secret-password");

    expect(shouldProxyScope(scoped, "grsai_api")).toBe(false);
    expect(shouldProxyScope(scoped, "grsai_site")).toBe(true);
    expect(shouldProxyScope(scoped, "custom_llm")).toBe(false);
    expect(shouldProxyScope(scoped, "models")).toBe(true);

    const allOn = { ...scoped, allTraffic: true };
    expect(shouldProxyScope(allOn, "grsai_api")).toBe(true);
    expect(shouldProxyScope(allOn, "custom_llm")).toBe(true);
    expect(formatProxySummary(allOn)).toBe("socks5h://alice:***@127.0.0.1:10808");

    const disabled = { ...allOn, enabled: false };
    expect(shouldProxyScope(disabled, "models")).toBe(false);
    expect(formatProxySummary(disabled)).toBe("direct");
  });
});
