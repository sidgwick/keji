import type { ModelConfig, NoteKind, Transcript } from "./types";
import { inlineStamp } from "./subtitles";

export type Content = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } } | { type: "video_url"; video_url: { url: string; fps: number } })[];
export type ChatTurn = { role: "user" | "assistant"; content: Content };
type Chunk = { error?: { message?: string }; choices?: { finish_reason?: string | null; delta?: { content?: unknown }; message?: { content?: unknown } }[] };

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : Array.isArray(value) ? value.map((item) => (item?.type === "text" && typeof item.text === "string" ? item.text : "")).join("") : "";

function parseReply(raw: string, isStream: boolean): { text: string; finish: string } {
  let out = "", finish = "";
  if (isStream || /^\s*data:\s*/m.test(raw)) {
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const body = s.slice(5).trim();
      if (!body || body === "[DONE]") continue;
      let chunk: Chunk;
      try { chunk = JSON.parse(body) as Chunk; } catch { continue; }
      if (chunk.error?.message) throw new Error(chunk.error.message);
      const ch = chunk.choices?.[0];
      if (ch?.finish_reason) finish = ch.finish_reason;
      out += textOf(ch?.delta?.content ?? ch?.message?.content);
    }
  } else {
    const json = JSON.parse(raw) as Chunk;
    if (json.error?.message) throw new Error(json.error.message);
    const ch = json.choices?.[0];
    if (ch?.finish_reason) finish = ch.finish_reason;
    out = textOf(ch?.message?.content ?? ch?.delta?.content);
  }
  return { text: out.replace(/<think>[\s\S]*?<\/think>/gi, "").trim(), finish };
}

export async function chat(config: ModelConfig, system: string, user: Content | ChatTurn[], signal: AbortSignal): Promise<string> {
  if (!config.url || !config.model) throw new Error("请先配置生成模型地址和模型 ID。");
  const url = new URL(config.url);
  if (!url.pathname.endsWith("/chat/completions")) url.pathname = `${url.pathname.replace(/\/$/, "")}/chat/completions`;
  const turns: ChatTurn[] = Array.isArray(user) && user.length > 0 && "role" in user[0]! ? (user as ChatTurn[]) : [{ role: "user", content: user as Content }];
  const messages = [
    ...(system ? [{ role: "system" as const, content: system }] : []),
    ...turns.map((turn, i) => ({
      role: turn.role,
      content: i === 0 && system && turn.role === "user"
        ? (typeof turn.content === "string" ? `${system}\n\n${turn.content}` : [{ type: "text" as const, text: system }, ...turn.content])
        : turn.content,
    })),
  ];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(url, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}) },
      body: JSON.stringify({ model: config.model, stream: true, temperature: config.temperature, messages }),
    });
    if (!response.ok)
      throw new Error(`模型请求失败：HTTP ${response.status} ${String(await response.text()).slice(0, 300)}${config.key ? "" : "：未读到 API Key，请到设置页重新保存。"}`);
    const { text, finish } = parseReply(await response.text(), (response.headers.get("content-type") || "").includes("text/event-stream"));
    if (text) return text;
    if (attempt === 0 && !signal.aborted) continue;
    throw new Error(finish === "length" ? "模型输出达到长度上限，未返回正文。" : "模型没有返回文本。");
  }
  throw new Error("模型没有返回文本。");
}

export function transcriptChunks(transcript: Transcript, maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const segment of transcript.segments) {
    const stamp = segment.start === undefined ? "" : `${inlineStamp(segment.start)} `;
    const line = `${stamp}${segment.text.trim()}\n`;
    if (current.length + line.length > maxChars && current) { chunks.push(current); current = ""; }
    if (line.length > maxChars) for (let offset = 0; offset < line.length; offset += maxChars) chunks.push(line.slice(offset, offset + maxChars));
    else current += line;
  }
  if (current) chunks.push(current);
  return chunks;
}

export function noteInstruction(kind: NoteKind, custom: string): string {
  const purpose = kind === "custom" ? custom.trim() : {
    detailed: "制作完整的学习笔记，保留主要概念、推导、例子和注意事项。",
    summary: "制作一页速览，突出核心主旨、因果链、必记结论和适用条件。",
    steps: "按实际操作顺序整理前置条件、分步命令或代码、验证方法和常见错误。",
    timeline: "按课程推进顺序整理阶段起止时间、关键主题和转折脉络。",
  }[kind];
  if (!purpose) throw new Error("请先填写自定义要求。");
  return `你是课程笔记编辑。${purpose}只使用提供的素材，不编造事实、引文或时间点。输出中文 Markdown，直接从正文标题开始，不写开场白或结束语。引用时间时只使用素材中已有的 [分:秒]。避免重复和空泛套话。`;
}
