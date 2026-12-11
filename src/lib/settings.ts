import { browser } from "wxt/browser";
import type { AsrProviderId, ChatProviderId, Mode, ModelConfig, Settings } from "./types";

export const defaultSettings: Settings = {
  model: {
    url: "",
    provider: "openai",
    model: "",
    key: "",
    mode: "text",
    temperature: 0.3,
    parallel: 2,
    contextTokens: 64000,
    prompt: "",
  },
  asr: { url: "", provider: "whisper", model: "", key: "", glossary: "" },
  webdav: { url: "", username: "", password: "", auto: false },
  study: { retention: 0.9, dailyLimit: 50, newLimit: 20, activeRecall: false, dailyNotify: false },
};

const MODES: Mode[] = ["text", "image", "video", "omni"];
const CHAT_PROVIDERS: ChatProviderId[] = ["openai", "ollama"];
const ASR_PROVIDERS: AsrProviderId[] = ["whisper", "openai", "ollama"];
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export const isSecureUrl = (url: URL): boolean =>
  url.protocol === "https:" ||
  (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));

export function validateSettingsUrls(
  settings: Settings,
  service?: "model" | "asr" | "webdav",
): string[] {
  const origins = (
    service ? [settings[service].url] : [settings.model.url, settings.asr.url, settings.webdav.url]
  )
    .filter(Boolean)
    .map((value) => {
      const url = new URL(value);
      if (!isSecureUrl(url)) throw new Error("远程服务必须使用 HTTPS；本机服务可使用 HTTP。");
      return `${url.protocol}//${url.hostname}/*`;
    });
  return [...new Set(origins)];
}

export function normalizeSettings(raw: unknown): Settings {
  const next = structuredClone(defaultSettings);
  if (!isPlainObject(raw)) return next;
  for (const [section, target] of Object.entries(next) as [keyof Settings, object][]) {
    const patch = raw[section];
    if (!isPlainObject(patch)) continue;
    for (const [key, fallback] of Object.entries(target)) {
      const value = patch[key];
      const valid =
        key === "mode"
          ? MODES.includes(value as Mode)
          : key === "provider"
            ? (section === "asr" ? ASR_PROVIDERS : CHAT_PROVIDERS).some((id) => id === value)
            : typeof value === typeof fallback &&
              (typeof value !== "number" || Number.isFinite(value));
      if (valid) (target as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

export function sanitizeSettings(settings: Settings, includeSecrets = false): Settings {
  const next = normalizeSettings(settings);
  if (!includeSecrets) {
    next.model.key = "";
    next.asr.key = "";
    next.webdav.password = "";
  }
  return next;
}

export function mergeImportedSettings(current: Settings, incoming: Settings): Settings {
  const next = normalizeSettings(incoming);
  // 同一服务地址允许尾部斜杠、大小写主机名等写法差异，避免误清空本机密钥。
  const same = (a: string, b: string) => {
    try {
      return (
        !!a && !!b && new URL(a).href.replace(/\/$/, "") === new URL(b).href.replace(/\/$/, "")
      );
    } catch {
      return a === b;
    }
  };
  const keep = (curUrl: string, nextUrl: string, curVal: string, nextVal: string) =>
    nextVal || (same(curUrl, nextUrl) ? curVal : "");
  next.model.key = keep(current.model.url, next.model.url, current.model.key, next.model.key);
  next.asr.key = keep(current.asr.url, next.asr.url, current.asr.key, next.asr.key);
  next.webdav.password = keep(
    current.webdav.url,
    next.webdav.url,
    current.webdav.password,
    next.webdav.password,
  );
  return next;
}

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
  const origins = validateSettingsUrls(settings, service);
  if (
    origins.length &&
    !(await browser.permissions.contains({ origins })) &&
    !(await browser.permissions.request({ origins }))
  )
    throw new Error("未获得服务域名访问权限。");
  if (persist) await browser.storage.local.set({ settings });
}
