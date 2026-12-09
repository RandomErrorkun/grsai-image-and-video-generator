/**
 * 全局与分流量 HTTP 代理配置模型与校验（纯逻辑层，供设置页、启动同步与 Rust HTTP 桥接共用）。
 *
 * 三层判定规则：
 * 1. `enabled === false`：全部流量均不走自定义代理，忽略下方所有代理开关；
 * 2. `enabled === true && allTraffic === true`：软件所有网络流量均走代理，忽略分项开关；
 * 3. `enabled === true && allTraffic === false`：按各流量分项开关独立决定是否走代理。
 */

export const PROXY_PROTOCOLS = ["http", "https", "socks5", "socks5h"] as const;
export type ProxyProtocol = (typeof PROXY_PROTOCOLS)[number];

export type ProxyScope = "grsai_api" | "grsai_site" | "custom_llm" | "models";

export const PROXY_PORT_MIN = 1;
export const PROXY_PORT_MAX = 65535;

export interface ProxyConfig {
  enabled: boolean;
  allTraffic: boolean;
  forGrsaiApi: boolean;
  forGrsaiSite: boolean;
  forCustomLlm: boolean;
  forModels: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username: string;
  password: string;
}

export const DEFAULT_PROXY_CONFIG: Readonly<ProxyConfig> = {
  enabled: false,
  allTraffic: true,
  forGrsaiApi: true,
  forGrsaiSite: true,
  forCustomLlm: true,
  forModels: true,
  protocol: "http",
  host: "127.0.0.1",
  port: 7890,
  username: "",
  password: "",
};

export function normalizeProxyProtocol(value: unknown): ProxyProtocol {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if ((PROXY_PROTOCOLS as readonly string[]).includes(lower)) {
      return lower as ProxyProtocol;
    }
  }
  return DEFAULT_PROXY_CONFIG.protocol;
}

export function normalizeProxyPort(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_PROXY_CONFIG.port;
  return Math.min(PROXY_PORT_MAX, Math.max(PROXY_PORT_MIN, Math.trunc(num)));
}

/** 清理代理主机名：去掉可能误填的协议前缀与尾部斜杠。 */
export function normalizeProxyHost(value: unknown): string {
  if (typeof value !== "string") return "";
  let host = value.trim();
  host = host.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  host = host.replace(/\/+$/, "");
  return host;
}

function boolOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function normalizeProxyConfig(input: Partial<Record<keyof ProxyConfig, unknown>>): ProxyConfig {
  return {
    enabled: Boolean(input.enabled),
    allTraffic: boolOrDefault(input.allTraffic, DEFAULT_PROXY_CONFIG.allTraffic),
    forGrsaiApi: boolOrDefault(input.forGrsaiApi, DEFAULT_PROXY_CONFIG.forGrsaiApi),
    forGrsaiSite: boolOrDefault(input.forGrsaiSite, DEFAULT_PROXY_CONFIG.forGrsaiSite),
    forCustomLlm: boolOrDefault(input.forCustomLlm, DEFAULT_PROXY_CONFIG.forCustomLlm),
    forModels: boolOrDefault(input.forModels, DEFAULT_PROXY_CONFIG.forModels),
    protocol: normalizeProxyProtocol(input.protocol),
    host: normalizeProxyHost(input.host),
    port: normalizeProxyPort(input.port),
    username: typeof input.username === "string" ? input.username.trim() : "",
    password: typeof input.password === "string" ? input.password : "",
  };
}

/** 按三层规则判断某个流量类型是否走代理。 */
export function shouldProxyScope(config: ProxyConfig, scope: ProxyScope): boolean {
  if (!config.enabled) return false;
  if (config.allTraffic) return true;
  switch (scope) {
    case "grsai_api":
      return config.forGrsaiApi;
    case "grsai_site":
      return config.forGrsaiSite;
    case "custom_llm":
      return config.forCustomLlm;
    case "models":
      return config.forModels;
  }
}

/** 生成用于界面提示与日志的安全代理摘要（永不含密码）。 */
export function formatProxySummary(config: ProxyConfig): string {
  if (!config.enabled || !config.host) return "direct";
  const auth = config.username ? `${config.username}:***@` : "";
  const base = `${config.protocol}://${auth}${config.host}:${config.port}`;
  if (config.allTraffic) return base;
  const activeCount = [
    config.forGrsaiApi,
    config.forGrsaiSite,
    config.forCustomLlm,
    config.forModels,
  ].filter(Boolean).length;
  return `${base} (${activeCount}/4)`;
}
