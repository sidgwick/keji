import katex from "katex";
import type { ModelConfig, NoteKind, Transcript } from "./types";
import { clock, inlineStamp, parseClock } from "./subtitles";

export type Content =
  | string
  | (
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
      | { type: "video_url"; video_url: { url: string; fps: number } }
    )[];
export type ChatTurn = { role: "user" | "assistant"; content: Content };
type Chunk = {
  error?: { message?: string };
  choices?: {
    finish_reason?: string | null;
    delta?: { content?: unknown };
    message?: { content?: unknown };
  }[];
};

const textOf = (v: unknown): string =>
  typeof v === "string"
    ? v
    : Array.isArray(v)
      ? v.map((i) => (i?.type === "text" && typeof i.text === "string" ? i.text : "")).join("")
      : "";
const stripThink = (s: string, streaming = false) =>
  s
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(streaming ? /<think>[\s\S]*$/i : /$^/, "")
    .trim();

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

export async function chat(
  config: ModelConfig,
  system: string,
  user: Content | ChatTurn[],
  signal: AbortSignal,
  onToken?: (text: string) => void,
): Promise<string> {
  if (!config.url || !config.model) throw new Error("请先配置生成模型地址和模型 ID。");
  const url = new URL(config.url);
  if (!url.pathname.endsWith("/chat/completions"))
    url.pathname = `${url.pathname.replace(/\/$/, "")}/chat/completions`;
  const turns: ChatTurn[] =
    Array.isArray(user) && user.length > 0 && "role" in user[0]!
      ? (user as ChatTurn[])
      : [{ role: "user", content: user as Content }];
  const messages = [...(system ? [{ role: "system" as const, content: system }] : []), ...turns];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        stream: true,
        temperature: config.temperature,
        messages,
      }),
    });
    if (!response.ok)
      throw new Error(
        `模型请求失败：HTTP ${response.status} ${String(await response.text()).slice(0, 300)}${config.key ? "" : "：未读到 API Key，请到设置页重新保存。"}`,
      );
    const isSse = (response.headers.get("content-type") || "").includes("text/event-stream");
    let text = "";
    let finish = "";
    if ((isSse || onToken) && response.body) {
      const reader = response.body.getReader();
      const dec = new TextDecoder();
      const st = { out: "", finish: "" };
      let raw = "";
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = dec.decode(value, { stream: true });
        raw += part;
        buf += part;
        if (isSse || /^\s*data:\s*/m.test(buf)) {
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || "";
          parseLines(lines, st);
          if (onToken) {
            const vis = stripThink(st.out, true);
            if (vis) onToken(vis);
          }
        }
      }
      buf += dec.decode();
      if (isSse || /^\s*data:\s*/m.test(raw)) {
        if (buf.trim()) parseLines([buf], st);
        text = stripThink(st.out);
        finish = st.finish;
      } else {
        ({ text, finish } = parseReply(raw, false));
        if (onToken && text) onToken(text);
      }
    } else ({ text, finish } = parseReply(await response.text(), isSse));
    if (text) return text;
    if (attempt === 0 && !signal.aborted) continue;
    throw new Error(
      finish === "length" ? "模型输出达到长度上限，未返回正文。" : "模型没有返回文本。",
    );
  }
  throw new Error("模型没有返回文本。");
}

export function transcriptChunks(transcript: Transcript, maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const segment of transcript.segments) {
    const line = `${segment.start === undefined ? "" : `${inlineStamp(segment.start)} `}${segment.text.trim()}\n`;
    if (current.length + line.length > maxChars && current) {
      chunks.push(current);
      current = "";
    }
    if (line.length > maxChars)
      for (let offset = 0; offset < line.length; offset += maxChars)
        chunks.push(line.slice(offset, offset + maxChars));
    else current += line;
  }
  if (current) chunks.push(current);
  return chunks;
}

const renderTex = (raw: string, displayMode = false) =>
  katex
    .renderToString(raw.trim(), { displayMode, throwOnError: false, strict: false, output: "html" })
    .replace(/\n+/g, " ")
    .replace(
      />([^<]+)</g,
      (_, t: string) => `>${t.replace(/[*_~]/g, (c) => `&#${c.charCodeAt(0)};`)}<`,
    );

export function preprocessMarkdown(text: string, assetUrls?: Record<string, string>): string {
  return text
    .replace(/`((?:\[\d+(?::\d{2}){1,2}\]\s*)+)`/g, "$1")
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part
        .replace(/asset:([0-9a-f-]{36})/g, (_, id) => assetUrls?.[id] || "")
        .replace(
          /(?<!\\)\$\$([\s\S]+?)\$\$/g,
          (_, e) => `\n<div class="math-block">${renderTex(e, true)}</div>\n`,
        )
        .replace(/(?<![\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g, (_, e) => renderTex(e, false))
        .replace(/(?<!~)~(?!~)/g, "&#126;")
        .replace(
          /\[(\d+):(\d{2})(?::(\d{2}))?\](?!\()([ \t]*(?!\!\[)([。，；：！？、,.!?）”】》]))?/g,
          (_, a, b, c, _s, p) => {
            const sec = c !== undefined ? +a * 3600 + +b * 60 + +c : +a * 60 + +b;
            const label = `${a}:${b}${c !== undefined ? `:${c}` : ""}`;
            return p
              ? `<span class="t-glue"><a href="#time=${sec}">${label}</a>${p}</span>`
              : `[${label}](#time=${sec})`;
          },
        );
    })
    .join("");
}

export type AnnoItem = { done: boolean; time?: number; text: string };
export function parseAnnotations(raw: string): AnnoItem[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const done = /^-\s*\[[xX]\]\s*/.test(line);
      let body = line.replace(/^-\s*\[[ xX]\]\s*|^[-*+]\s+|^>\s*/, "").trim();
      const m = body.match(/^\[(\d+(?::\d{2}){1,2})\]\s*(.*)$/);
      const time = m ? parseClock(m[1]!) : undefined;
      if (m && time !== undefined) body = m[2]!.trim();
      return { done, ...(time !== undefined ? { time } : {}), text: body };
    })
    .filter((i) => i.text || i.time !== undefined);
}
export const serializeAnnotations = (items: AnnoItem[]) =>
  items
    .map(
      (i) =>
        `- [${i.done ? "x" : " "}] ${i.time !== undefined ? `[${clock(i.time)}] ` : ""}${i.text.trim()}`,
    )
    .join("\n");

export function cleanPreviewBody(md: string): string {
  const line =
    md
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !/^#+\s|^---+$|^!\[/.test(l)) || "";
  return (
    line
      .replace(/^([-*+]|\d+\.)\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/[*_~]+/g, "")
      .replace(/\s*\[\d+(?::\d{2}){1,2}\]/g, "")
      .trim() || "暂无正文"
  );
}

export function noteInstruction(kind: NoteKind, custom: string): string {
  const purpose =
    kind === "custom"
      ? custom.trim()
      : {
          detailed:
            "开篇给出 3–4 条可检验学习目标与 1 句核心主线；主体按 4–7 个（最多 8 个）高内聚 “## ” 知识块组织核心原理、关键代码/命令模板与易错点，文末附 1 张易混点速查表。严禁逐句扩写、口语寒暄与同义重复；纯讲解正文控制在素材 20%–35%（≤ 4,000 字），含代码总篇幅不超过 7,500 字；全篇仅在章节开头与难点处保留 12–25 个 [分:秒]。",
          summary:
            "制作 3 分钟一页速览，固定 3–5 个 “## ” 小节，只提炼核心主旨、因果链、必记结论与 1 张关键对照表。总字数控制在素材 8%–15%（纯文字 1,000–2,000 字，代码课不超过 2,500 字），保留 5–10 个 [分:秒]。",
          steps:
            "按实际操作顺序分 3–6 个阶段提炼前置条件、可复用命令/代码模板、验证方法与常见误区；删除冗余过程叙述，控制在素材 12%–25%（≤ 3,500 字），保留 8–15 个 [分:秒]。",
          timeline:
            "按课程推进梳理 6–10 个阶段起止时间、主题转折与重点提示；控制在 800–1,500 字，仅保留关键转折节点 [分:秒]。",
        }[kind];
  if (!purpose) throw new Error("请先填写自定义要求。");
  return `你是课程笔记编辑。${purpose}只使用素材事实与已有 [分:秒]，不编造内容。输出中文 Markdown，直接从 “## ” 小节标题开始，不输出重复的 “# ” 总标题，不写开场白、结束语或“合并/整理版/素材/片段”等元话术。`;
}
