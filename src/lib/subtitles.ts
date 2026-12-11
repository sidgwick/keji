import type { Segment } from "./types";

function seconds(value: string): number {
  const parts = value.replace(",", ".").split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) throw new Error("字幕时间格式无效。");
  return parts.reduce((total, part) => total * 60 + part, 0);
}

export function parseSubtitle(input: string): Segment[] {
  const blocks = input
    .replace(/^\uFEFF/, "")
    .replace(/\r/g, "")
    .split(/\n\s*\n/);
  const segments: Segment[] = [];
  for (const block of blocks) {
    const lines = block.trim().split("\n");
    const lineIndex = lines.findIndex((line) => line.includes("-->"));
    if (lineIndex < 0) continue;
    const match = lines[lineIndex]?.match(
      /(\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3}/,
    );
    if (!match) throw new Error("字幕包含无法识别的时间。");
    const [startText, endText] = match[0].split(/\s*-->\s*/);
    if (!startText || !endText) throw new Error("字幕时间格式无效。");
    const start = seconds(startText);
    const end = seconds(endText);
    const text = lines
      .slice(lineIndex + 1)
      .join("\n")
      .trim();
    if (!text || end <= start) throw new Error("字幕包含空文本或无效时间区间。");
    segments.push({ start, end, text });
  }
  if (!segments.length) throw new Error("文件没有有效字幕。");
  return segments;
}

function stamp(value: number, separator: string): string {
  const ms = Math.round(value * 1000);
  const p = (n: number, digits: number) => String(n).padStart(digits, "0");
  return `${p(Math.floor(ms / 3600000), 2)}:${p(Math.floor(ms / 60000) % 60, 2)}:${p(Math.floor(ms / 1000) % 60, 2)}${separator}${p(ms % 1000, 3)}`;
}

export function exportSubtitle(segments: Segment[], format: "srt" | "vtt"): string {
  if (segments.some((item) => item.review)) throw new Error("字幕含待校对片段，请先校对后导出。");
  if (
    !segments.length ||
    segments.some((item) => item.start === undefined || item.end === undefined)
  )
    throw new Error("文字稿含未对齐片段，不能导出字幕。");
  const timed = segments.filter(
    (item): item is Segment & { start: number; end: number } =>
      item.start !== undefined &&
      item.end !== undefined &&
      item.end > item.start &&
      item.text.trim().length > 0,
  );
  if (timed.length !== segments.length) throw new Error("字幕含无效时间或空文本，请先校对。");
  const sep = format === "srt" ? "," : ".";
  const cues = timed.map(
    (item, i) =>
      `${format === "srt" ? `${i + 1}\n` : ""}${stamp(item.start, sep)} --> ${stamp(item.end, sep)}\n${item.text.trim()}`,
  );
  return `${format === "vtt" ? "WEBVTT\n\n" : ""}${cues.join("\n\n")}\n`;
}

export function markSubtitleOverlaps(segments: Segment[]): Segment[] {
  let lastEnd = -Infinity;
  return segments.map((segment) => {
    const overlaps = segment.start !== undefined && segment.start < lastEnd - 0.05;
    if (segment.end !== undefined) lastEnd = Math.max(lastEnd, segment.end);
    return overlaps ? { ...segment, review: segment.review || "字幕时间重叠，请校对。" } : segment;
  });
}

const pad = (value: number) => String(Math.floor(value)).padStart(2, "0");
export const clock = (value: number) =>
  value >= 3600
    ? [Math.floor(value / 3600), Math.floor(value / 60) % 60, value % 60].map(pad).join(":")
    : `${Math.floor(value / 60)}:${pad(value % 60)}`;
export const inlineStamp = (value: number) => `[${pad(value / 60)}:${pad(value % 60)}]`;
export const stamped = (start: number | undefined, text: string) =>
  `${start === undefined ? "" : `${inlineStamp(start)} `}${text}`;
export function parseClock(raw: string): number | undefined {
  const t = raw.trim().replace(/^\[|\]$/g, "");
  const p = t ? t.split(":").map(Number) : [];
  return p.length && p.length <= 3 && p.every((n) => Number.isFinite(n) && n >= 0)
    ? p.reduce((a, b) => a * 60 + b, 0)
    : undefined;
}
const LANGS: Record<string, string> = {
  chinese: "中文",
  mandarin: "中文",
  english: "英文",
  japanese: "日文",
  korean: "韩文",
  cantonese: "粤语",
};
export const langName = (raw: string) => LANGS[raw.trim().toLowerCase()] || raw;

export function formatInlineTranscript(segments: Segment[]): string {
  return segments.map(({ start, text }) => stamped(start, text)).join("\n");
}

export function parseInlineTranscript(input: string, previous: Segment[]): Segment[] {
  if (!input.trim()) return [];
  const byTime = new Map<string, Segment[]>();
  for (const segment of previous) {
    if (segment.start === undefined) continue;
    const key = inlineStamp(segment.start);
    const matches = byTime.get(key) || [];
    matches.push(segment);
    byTime.set(key, matches);
  }
  if (!byTime.size)
    return input
      .replace(/\r/g, "")
      .split("\n")
      .map((text) => ({ text }));
  const blocks = input.replace(/\r/g, "").split(/(?=^\[\d{1,3}:[0-5]\d\]\s?)/m);
  const result = blocks.map((block) => {
    const match = block.match(/^\[(\d{1,3}):([0-5]\d)\]\s?/);
    if (!match) return { text: block, review: "此行缺少时间戳，请在字幕校对中确认" };
    const sec = Number(match[1]) * 60 + Number(match[2]);
    const prior = byTime.get(inlineStamp(sec))?.shift();
    const text = block.slice(match[0].length).replace(/\n$/, "");
    return prior ? { ...prior, text } : { start: sec, text, review: "时间需要在字幕校对中确认" };
  });
  return blocks.length === previous.length
    ? result
    : result.map((s) => ({ ...s, review: s.review || "字幕条数变化，请展开校对" }));
}

export function validateCues(segments: Segment[], duration: number): void {
  let lastEnd = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (
      seg.start === undefined ||
      seg.end === undefined ||
      !Number.isFinite(seg.start) ||
      !Number.isFinite(seg.end) ||
      seg.start < 0 ||
      seg.end <= seg.start ||
      !seg.text.trim()
    )
      throw new Error(`第 ${i + 1} 条字幕存在无效时间或空文本，请先校对。`);
    if (seg.end > duration + 0.5)
      throw new Error(`第 ${i + 1} 条字幕（${clock(seg.start)}）超出视频总长，请先校对。`);
    if (seg.start < lastEnd - 0.05)
      throw new Error(`第 ${i + 1} 条字幕（${clock(seg.start)}）存在时间重叠，请先校对。`);
    lastEnd = seg.end;
  }
}
