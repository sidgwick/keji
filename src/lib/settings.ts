import { browser } from "wxt/browser";
import type { ModelConfig, Settings } from "./types";

export const defaultSettings: Settings = {
  model: {
    url: "",
    model: "",
    key: "",
    mode: "text",
    temperature: 0.3,
    parallel: 2,
    contextTokens: 64000,
    prompt: "",
  },
  asr: { url: "", model: "", key: "", glossary: "" },
  webdav: { url: "", username: "", password: "", auto: false },
  study: { retention: 0.9, dailyLimit: 50, newLimit: 20, activeRecall: false },
};

export async function getSettings(): Promise<Settings> {
  const saved = (
    browser.storage?.local
      ? (await browser.storage.local.get("settings")).settings
      : await browser.runtime.sendMessage({ type: "settings" })
  ) as Partial<Settings> | undefined;
  return {
    model: { ...defaultSettings.model, ...saved?.model },
    asr: { ...defaultSettings.asr, ...saved?.asr },
    webdav: { ...defaultSettings.webdav, ...saved?.webdav },
    study: { ...defaultSettings.study, ...saved?.study },
  };
}

export async function getModelConfig(override?: Partial<ModelConfig>): Promise<ModelConfig> {
  const saved = (await getSettings()).model;
  return { ...saved, ...override, key: override?.key || saved.key };
}

export async function saveSettings(
  settings: Settings,
  persist = true,
  service?: "model" | "asr" | "webdav",
): Promise<void> {
  const origins = (
    service ? [settings[service].url] : [settings.model.url, settings.asr.url, settings.webdav.url]
  )
    .filter(Boolean)
    .map((value) => {
      const url = new URL(value);
      if (
        url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
        throw new Error("远程服务必须使用 HTTPS；本机服务可使用 HTTP。");
      return `${url.protocol}//${url.hostname}/*`;
    });
  const uniqueOrigins = [...new Set(origins)];
  if (
    uniqueOrigins.length &&
    !(await browser.permissions.contains({ origins: uniqueOrigins })) &&
    !(await browser.permissions.request({ origins: uniqueOrigins }))
  )
    throw new Error("未获得服务域名访问权限。");
  if (persist) await browser.storage.local.set({ settings });
}
