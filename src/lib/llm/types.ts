import type { AsrConfig, ModelConfig, Segment } from "../types";

export type Part =
  | { type: "text"; text: string }
  | { type: "image"; url: string }
  | { type: "video"; url: string; fps: number };
export type Content = string | Part[];
export type ChatTurn = { role: "user" | "assistant"; content: Content };
export type ChatRequest = { system: string; turns: ChatTurn[] };
export type FinishReason = "stop" | "length";
export type ChatEvent = { type: "text"; text: string } | { type: "finish"; reason: FinishReason };

export type Word = { start: number; end: number; word: string };
export type AsrRequest = { pcm: Float32Array; prompt: string; maxTokens: number };
export type AsrReply = {
  text: string;
  language: string;
  words?: Word[];
  segments?: { start: number; end: number; text: string }[];
};
export type AsrResult = { text: string; language: string; cues: Segment[] };

export type MediaSupport = { image: boolean; video: boolean };

export const CAPABILITY_HINT =
  "当前模型不接受图片或视频输入：请在设置中改用支持该能力的模型，或把「模型能力」切回「仅文本」。";
export const AUDIO_HINT =
  "语音识别服务拒绝了音频输入：请确认当前地址对应的模型支持音频（如 Whisper、SenseVoice、Qwen3-ASR），而不是纯文本模型。";

const MEDIA = /image|video|audio|vision|modalit|图片|图像|视频|音频|多模态/i;
const DENY =
  /not support|unsupported|invalid|does not|unrecognized|unknown|only text|must be|不支持|仅支持文本|只支持文本/i;

export const deniesMedia = (body: string) => MEDIA.test(body) && DENY.test(body);

export const mediaHint = (status: number, request: ChatRequest) =>
  [400, 422].includes(status) &&
  request.turns.some(
    (turn) => Array.isArray(turn.content) && turn.content.some((p) => p.type !== "text"),
  )
    ? "；本次请求带图片或视频，模型不支持该输入时也是这个错误：请改用支持多模态的模型，或把「模型能力」切回「仅文本」。"
    : "";

export const stripThink = (s: string, streaming = false) =>
  s
    .replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, "")
    .replace(streaming ? /<(think|thinking)>[\s\S]*$/i : /$^/, "")
    .trim();

export const base64Body = (url: string) => url.slice(url.indexOf(",") + 1);

export const jsonHeaders = (key: string) => ({
  "Content-Type": "application/json",
  ...(key ? { Authorization: `Bearer ${key}` } : {}),
});

export const errorText = (error: unknown): string =>
  typeof error === "string" ? error : ((error as { message?: string } | undefined)?.message ?? "");

export const localhostForbidden = (url: string) =>
  /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url)
    ? new Error(
        "Ollama 拒绝了浏览器扩展请求（HTTP 403）。请设置环境变量 OLLAMA_ORIGINS=* 后重启 Ollama。",
      )
    : undefined;

export const asrFailure = (error: unknown, status: number, url: string): Error => {
  if (status === 403) {
    const hint = localhostForbidden(url);
    if (hint) return hint;
  }
  const text = errorText(error) || `HTTP ${status}`;
  return new Error(deniesMedia(text) ? AUDIO_HINT : `语音识别接口错误：${text}`);
};

export type ChatProvider = {
  media: MediaSupport;
  chat(request: ChatRequest, config: ModelConfig, signal: AbortSignal): AsyncIterable<ChatEvent>;
};

export type AsrProvider = (
  request: AsrRequest,
  config: AsrConfig,
  signal: AbortSignal,
) => Promise<AsrReply>;
