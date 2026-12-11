import { asrText, joined } from "../../asr";
import { dataUrl, wav } from "../../media";
import {
  asrFailure,
  base64Body,
  CAPABILITY_HINT,
  deniesMedia,
  jsonHeaders,
  mediaHint,
  stripThink,
} from "../types";
import type { AsrProvider, ChatEvent, ChatProvider, Content, FinishReason } from "../types";

type Chunk = {
  error?: { message?: string };
  choices?: {
    finish_reason?: string | null;
    delta?: { content?: string | ({ text?: unknown } | null)[] };
    message?: { content?: string | ({ text?: unknown } | null)[] };
  }[];
};
type Reply = {
  error?: { message?: string } | string;
  choices?: { message?: { content?: string | ({ text?: unknown } | null)[] } }[];
};

const textOf = (v: unknown): string =>
  typeof v === "string"
    ? v
    : Array.isArray(v)
      ? v.map((i) => (i?.type === "text" && typeof i.text === "string" ? i.text : "")).join("")
      : "";

function parseLines(lines: string[], state: { out: string; finish: string }) {
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith("data:")) continue;
    const body = s.slice(5).trim();
    if (!body || body === "[DONE]") continue;
    let chunk: Chunk;
    try {
      chunk = JSON.parse(body) as Chunk;
    } catch {
      continue;
    }
    if (chunk.error?.message) throw new Error(chunk.error.message);
    const ch = chunk.choices?.[0];
    if (ch?.finish_reason) state.finish = ch.finish_reason;
    state.out += textOf(ch?.delta?.content ?? ch?.message?.content);
  }
}

function parseReply(raw: string, isStream: boolean): { text: string; finish: string } {
  const state = { out: "", finish: "" };
  if (isStream || /^\s*data:\s*/m.test(raw)) parseLines(raw.split(/\r?\n/), state);
  else {
    const json = JSON.parse(raw) as Chunk;
    if (json.error?.message) throw new Error(json.error.message);
    const ch = json.choices?.[0];
    if (ch?.finish_reason) state.finish = ch.finish_reason;
    state.out = textOf(ch?.message?.content ?? ch?.delta?.content);
  }
  return { text: stripThink(state.out), finish: state.finish };
}

const wire = (content: Content) =>
  typeof content === "string"
    ? content
    : content.map((p) =>
        p.type === "image"
          ? { type: "image_url", image_url: { url: p.url } }
          : p.type === "video"
            ? { type: "video_url", video_url: { url: p.url, fps: p.fps } }
            : { type: "text", text: p.text },
      );

const reasonOf = (finish: string): FinishReason => (finish === "length" ? "length" : "stop");

function* whole(raw: string, isStream: boolean): Generator<ChatEvent> {
  const { text, finish } = parseReply(raw, isStream);
  if (text) yield { type: "text", text };
  yield { type: "finish", reason: reasonOf(finish) };
}

export const openaiChat: ChatProvider = {
  media: { image: true, video: true },
  chat: async function* (request, config, signal) {
    const url = new URL(config.url);
    if (!url.pathname.endsWith("/chat/completions"))
      url.pathname = `${url.pathname.replace(/\/$/, "")}/chat/completions`;
    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: jsonHeaders(config.key),
      body: JSON.stringify({
        model: config.model,
        stream: true,
        temperature: config.temperature,
        messages: [
          ...(request.system ? [{ role: "system", content: request.system }] : []),
          ...request.turns.map((turn) => ({ role: turn.role, content: wire(turn.content) })),
        ],
      }),
    });
    if (!response.ok) {
      const body = String(await response.text()).slice(0, 300);
      if (deniesMedia(body)) throw new Error(CAPABILITY_HINT);
      throw new Error(
        `模型请求失败：HTTP ${response.status} ${body}${mediaHint(response.status, request)}${config.key ? "" : "：未读到 API Key，请到设置页重新保存。"}`,
      );
    }
    const isSse = (response.headers.get("content-type") || "").includes("text/event-stream");
    if (!response.body) {
      yield* whole(await response.text(), isSse);
      return;
    }
    const state = { out: "", finish: "" };
    let shown = "";
    const grow = (): ChatEvent | undefined => {
      const text = stripThink(state.out, true);
      if (text === shown) return undefined;
      shown = text;
      return { type: "text", text };
    };
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    let raw = "";
    let buf = "";
    let sse = isSse;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = dec.decode(value, { stream: true });
      raw += part;
      buf += part;
      if (!sse && /^\s*data:\s*/m.test(buf)) sse = true;
      if (!sse) continue;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      parseLines(lines, state);
      const event = grow();
      if (event) yield event;
    }
    if (!sse) {
      yield* whole(raw, false);
      return;
    }
    buf += dec.decode();
    if (buf.trim()) parseLines([buf], state);
    const event = grow();
    if (event) yield event;
    yield { type: "finish", reason: reasonOf(state.finish) };
  },
};

export const openaiAsr: AsrProvider = async (request, config, signal) => {
  const attachment = base64Body(await dataUrl(wav(request.pcm)));
  const response = await fetch(config.url, {
    method: "POST",
    signal,
    headers: jsonHeaders(config.key),
    body: JSON.stringify({
      model: config.model,
      stream: false,
      temperature: 0,
      max_tokens: request.maxTokens,
      messages: [
        ...(request.prompt ? [{ role: "system", content: request.prompt }] : []),
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: /aliyuncs\.com/i.test(config.url)
                ? { data: `data:audio/wav;base64,${attachment}` }
                : { data: attachment, format: "wav" },
            },
          ],
        },
      ],
    }),
  });
  const payload = (await response.json().catch(() => null)) as Reply | null;
  if (!response.ok)
    throw asrFailure(payload?.error ?? `HTTP ${response.status}`, response.status, config.url);
  const content = payload?.choices?.[0]?.message?.content;
  if (content === undefined)
    throw new Error("服务已响应，但返回格式不符合预期（缺少 message 或 choices 字段）。");
  return asrText(joined(content));
};
