import { asrText } from "../../asr";
import { dataUrl, wav } from "../../media";
import {
  asrFailure,
  base64Body,
  CAPABILITY_HINT,
  deniesMedia,
  jsonHeaders,
  errorText,
  localhostForbidden,
  mediaHint,
  stripThink,
} from "../types";
import type { AsrProvider, ChatEvent, ChatProvider, ChatRequest, FinishReason } from "../types";

type Reply = {
  message?: { content?: string };
  error?: { message?: string } | string;
  done?: boolean;
  done_reason?: string;
};

const messages = (request: ChatRequest) => [
  ...(request.system ? [{ role: "system", content: request.system }] : []),
  ...request.turns.map((turn) => {
    if (typeof turn.content === "string") return { role: turn.role, content: turn.content };
    if (turn.content.some((p) => p.type === "video"))
      throw new Error(
        "Ollama 原生接口不支持视频画面：请改用「图文多模态」，或把地址改为 /v1 基础地址。",
      );
    const images = turn.content.flatMap((p) => (p.type === "image" ? [base64Body(p.url)] : []));
    const text = turn.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    return { role: turn.role, content: text, ...(images.length ? { images } : {}) };
  }),
];

export const ollamaChat: ChatProvider = {
  media: { image: true, video: false },
  chat: async function* (request, config, signal) {
    const response = await fetch(config.url, {
      method: "POST",
      signal,
      headers: jsonHeaders(config.key),
      body: JSON.stringify({
        model: config.model,
        stream: true,
        think: false,
        options: { temperature: config.temperature, num_ctx: config.contextTokens },
        messages: messages(request),
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as Reply | null;
      const reason = errorText(payload?.error);
      const hint = response.status === 403 ? localhostForbidden(config.url) : undefined;
      if (hint) throw hint;
      if (deniesMedia(reason || "")) throw new Error(CAPABILITY_HINT);
      throw new Error(
        `模型请求失败：HTTP ${response.status} ${reason || ""}${mediaHint(response.status, request)}`.trim(),
      );
    }
    let reason: FinishReason = "stop";
    let out = "";
    let shown = "";
    const grow = (line: string): ChatEvent | undefined => {
      if (line.trim()) {
        try {
          const chunk = JSON.parse(line) as Reply;
          if (chunk.error) throw new Error(errorText(chunk.error));
          if (chunk.done && chunk.done_reason === "length") reason = "length";
          out += chunk.message?.content || "";
        } catch (error) {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        }
      }
      const text = stripThink(out, true);
      if (text === shown) return undefined;
      shown = text;
      return { type: "text", text };
    };
    const dec = new TextDecoder();
    const reader = response.body?.getReader();
    let buf = "";
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        const event = grow(line);
        if (event) yield event;
      }
    }
    for (const line of `${buf}${dec.decode()}`.split("\n")) {
      const event = grow(line);
      if (event) yield event;
    }
    yield { type: "finish", reason };
  },
};

export const ollamaAsr: AsrProvider = async (request, config, signal) => {
  const attachment = base64Body(await dataUrl(wav(request.pcm)));
  const response = await fetch(config.url, {
    method: "POST",
    signal,
    headers: jsonHeaders(config.key),
    body: JSON.stringify({
      model: config.model,
      stream: false,
      keep_alive: "10m",
      options: { temperature: 0, num_predict: request.maxTokens },
      messages: [
        ...(request.prompt ? [{ role: "system", content: request.prompt }] : []),
        { role: "user", content: "", images: [attachment] },
      ],
    }),
  });
  const payload = (await response.json().catch(() => null)) as Reply | null;
  if (!response.ok)
    throw asrFailure(payload?.error ?? `HTTP ${response.status}`, response.status, config.url);
  const content = payload?.message?.content;
  if (typeof content !== "string")
    throw new Error("服务已响应，但返回格式不符合预期（缺少 message 或 choices 字段）。");
  return asrText(content);
};
