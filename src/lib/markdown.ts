import katex from "katex";
import type { NoteKind, Transcript } from "./types";
import { clock, parseClock, stamped } from "./subtitles";

export function transcriptChunks(transcript: Transcript, maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const segment of transcript.segments) {
    const line = `${stamped(segment.start, segment.text.trim())}\n`;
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

// 笔记超限硬校验：整合后仍超小节/字数上限时截断，并显式提示（EDU 4 规则版）
// [小节上限, 字数上限]；custom 不限
// prettier-ignore
const NOTE_LIMITS: Partial<Record<NoteKind, [number, number]>> = {
  detailed: [8, 7500], summary: [5, 2500], steps: [6, 3500], timeline: [10, 1500],
};
export function enforceNoteLimits(markdown: string, kind: NoteKind) {
  const limit = NOTE_LIMITS[kind];
  if (!limit) return { markdown, truncated: false };
  const starts = [...markdown.matchAll(/^##\s/gm)].map((m) => m.index!);
  let out = markdown;
  // prettier-ignore
  if (starts.length > limit[0]) out = out.slice(0, starts[limit[0]]).trimEnd();
  if (out.length > limit[1]) {
    const para = out.lastIndexOf("\n\n", limit[1]);
    out = out.slice(0, para > limit[1] * 0.6 ? para : limit[1]).trimEnd();
  }
  const cut = out !== markdown;
  // prettier-ignore
  const note = "\n\n> ⚠ 内容超出本版式篇幅上限，已截断；完整素材见文字稿，可分主题生成自定义笔记。";
  return { markdown: cut ? out + note : out, truncated: cut };
}

// 代码/机器码 token 对齐检查（EDU 1 规则版）：笔记代码块中的长 token 若不在文字稿中，标黄提示核对
export function markUnverifiedTokens(markdown: string, transcriptText: string): string {
  if (!transcriptText.trim()) return markdown;
  const hay = transcriptText.toLowerCase();
  // prettier-ignore
  return markdown.replace(/```[\s\S]*?```/g, (block) =>
    block.replace(/\b(?:0x[0-9a-f]{4,}|[0-9a-f]{8,}|[A-Za-z][A-Za-z0-9_]{7,})\b/gi, (t) =>
      hay.includes(t.toLowerCase()) ? t : `<mark class="tok-unverified">${t}</mark>`));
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
