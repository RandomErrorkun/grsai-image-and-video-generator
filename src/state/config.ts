import { createConfigStore, DEFAULT_CONFIG } from "../core/config";
import { normalizeProxyConfig, type ProxyConfig } from "../core/proxy";
import { platform } from "../platform";

/** 全局配置存储，对应源项目的 core.config.cfg（cfg.get / cfg.set）。 */
export const cfg = createConfigStore(platform.configStorage);

/** 从全局配置中读取规范化后的代理配置。 */
export function readProxyConfig(): ProxyConfig {
  return normalizeProxyConfig({
    enabled: cfg.get("proxy_enabled", DEFAULT_CONFIG.proxy_enabled),
    allTraffic: cfg.get("proxy_all", DEFAULT_CONFIG.proxy_all),
    forGrsaiApi: cfg.get("proxy_for_grsai_api", DEFAULT_CONFIG.proxy_for_grsai_api),
    forGrsaiSite: cfg.get("proxy_for_grsai_site", DEFAULT_CONFIG.proxy_for_grsai_site),
    forCustomLlm: cfg.get("proxy_for_custom_llm", DEFAULT_CONFIG.proxy_for_custom_llm),
    forModels: cfg.get("proxy_for_models", DEFAULT_CONFIG.proxy_for_models),
    protocol: cfg.get("proxy_protocol", DEFAULT_CONFIG.proxy_protocol),
    host: cfg.get("proxy_host", DEFAULT_CONFIG.proxy_host),
    port: cfg.get("proxy_port", DEFAULT_CONFIG.proxy_port),
    username: cfg.get("proxy_username", DEFAULT_CONFIG.proxy_username),
    password: cfg.get("proxy_password", DEFAULT_CONFIG.proxy_password),
  });
}

/** 将代理配置同步到底层 HTTP 客户端（启动时与保存设置时调用）。 */
export async function syncHttpProxy(override?: ProxyConfig): Promise<void> {
  const proxy = override ?? readProxyConfig();
  await platform.http.setProxy(proxy).catch(() => {});
}

/** 启动时先解析数据目录、读完配置、同步代理并放行输出目录，再渲染界面，主题和语言才不会先闪一下默认值。 */
export async function loadConfig(): Promise<void> {
  await platform.init();
  await cfg.load();
  await syncHttpProxy();
  const folder = String(cfg.get("output_folder", DEFAULT_CONFIG.output_folder) || DEFAULT_CONFIG.output_folder);
  const resolved = platform.paths.absolute(folder, platform.dataDir);
  await platform.media.allow([resolved], true).catch(() => {});
}
