import type { Word } from "./llm/types";
import type { Segment } from "./types";

const round = (value: number) => Math.round(value * 100) / 100;
export const joined = (v: string | ({ text?: unknown } | null)[]) =>
  Array.isArray(v) ? v.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("") : v;

export function asrText(value: string): { text: string; language: string } {
  const clean = String(value || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\|im_end\|>/g, "")
    .trim();
  const found = clean.match(/^(?:language\s+([^\n<]+?)\s*)?<asr_text>([\s\S]*)$/i);
  if (!found) return { text: clean, language: "" };
  const language = String(found[1] || "").trim();
  return {
    text: String(found[2] || "").trim(),
    language: /^none$/i.test(language) ? "" : language,
  };
}

export const cleanAsrText = (value: string | ({ text?: unknown } | null)[]) =>
  asrText(joined(value)).text;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const chars = (value: string) =>
  (value.match(CJK)?.length || 0) +
  (value.replace(CJK, " ").match(/[A-Za-z0-9]+(?:[._'/-][A-Za-z0-9]+)*/g)?.length || 0) * 1.4;
const join = (left: string, right: string) =>
  /[A-Za-z0-9.!?]$/.test(left) && /^[A-Za-z0-9]/.test(right)
    ? `${left} ${right}`
    : `${left}${right}`;

function clauses(value: string): string[] {
  const closing = new Set(["”", "’", "」", "』", "）", ")"]);
  const result: string[] = [];
  let cursor = 0;
  let index = 0;
  while (index < value.length) {
    const ch = value[index]!;
    const isCjk = /[。！？；]/.test(ch);
    const isAsc = ch === "!" || ch === "?";
    const isDot =
      ch === "." &&
      !(
        value[index - 1] === "." ||
        value[index + 1] === "." ||
        /[\dA-Za-z]/.test(value[index + 1] || "") ||
        (index >= 2 && value[index - 2] === "." && /[A-Za-z]/.test(value[index - 1]!))
      );
    if (isCjk || isAsc || isDot) {
      let end = index + 1;
      while (
        end < value.length &&
        ((isCjk && /[。！？；]/.test(value[end]!)) ||
          (isAsc && (value[end] === "!" || value[end] === "?")))
      )
        end += 1;
      while (end < value.length && closing.has(value[end]!)) end += 1;
      if (isCjk || end === value.length || value[end] === " ") {
        const clause = value.slice(cursor, end).trim();
        if (clause) result.push(clause);
        for (index = end; index < value.length && value[index] === " "; index += 1);
        cursor = index;
        continue;
      }
    }
    index += 1;
  }
  const rest = value.slice(cursor).trim();
  return rest ? [...result, rest] : result;
}

function splitLong(clause: string): string[] {
  const total = chars(clause);
  if (total <= 42) return [clause];
  let cut = 0;
  let best = Infinity;
  for (let i = 0; i < clause.length; i += 1) {
    if (!/[，,、：:]/.test(clause[i]!)) continue;
    const headChars = chars(clause.slice(0, i + 1).trim());
    const tailChars = chars(clause.slice(i + 1).trim());
    if (headChars < 16 || tailChars < 16) continue;
    const distance = Math.abs(headChars - total / 2);
    if (distance < best) {
      best = distance;
      cut = i + 1;
    }
  }
  return cut
    ? [...splitLong(clause.slice(0, cut).trim()), ...splitLong(clause.slice(cut).trim())]
    : [clause];
}

export function sentences(value: string, start: number, end: number): Segment[] {
  const clean = String(value || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return [];
  const from = Math.max(0, Number(start) || 0);
  const to = Math.max(from, Number(end) || from);
  const span = to - from;
  const length = chars(clean);
  if (span <= 4 || length < 20) return [{ start: round(from), end: round(to), text: clean }];
  const merged: string[] = [];
  for (const clause of clauses(clean)) {
    const prev = merged.at(-1);
    if (prev && (chars(prev) < 8 || chars(clause) < 8))
      merged[merged.length - 1] = join(prev, clause);
    else merged.push(clause);
  }
  const total = merged.reduce((sum, item) => sum + chars(item), 0) || length;
  const parts = merged.flatMap((c) => {
    const sz = chars(c);
    return sz > 42 && total > 0 && (sz / total) * span > 8 ? splitLong(c) : [c];
  });
  if (parts.length <= 1) return [{ start: round(from), end: round(to), text: parts[0] || clean }];
  const weights = parts.map(chars);
  const sum = weights.reduce((l, r) => l + r, 0);
  const result: Segment[] = [];
  let cursor = from;
  parts.forEach((part, i) => {
    const begin = i === 0 ? from : cursor;
    const share = sum > 0 ? weights[i]! / sum : 1 / parts.length;
    const limit = i === parts.length - 1 ? to : Math.min(to, begin + span * share);
    result.push({ start: round(begin), end: round(Math.max(begin, limit)), text: part });
    cursor = limit;
  });
  return result;
}

const minimum = (v: string, inside: boolean) =>
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(v)
    ? inside
      ? 3
      : 2
    : inside
      ? 6
      : 5;

function normalizeWithMap(value: string): { norm: string; ends: number[] } {
  let norm = "";
  const ends: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (/[\s\p{P}\p{S}]/u.test(ch)) continue;
    norm += ch.toLowerCase();
    ends.push(i + 1);
  }
  return { norm, ends };
}

export function dedupeTranscriptOverlap(previous: string, next: string): string {
  const raw = String(next || "").trim();
  const left = asrText(String(previous || ""));
  const right = asrText(raw);
  if (!left.text || !right.text) return raw;
  const tail = normalizeWithMap(left.text.slice(-48)).norm;
  const { norm: head, ends } = normalizeWithMap(right.text.slice(0, 48));
  const findCut = (leftPart: string, shift: number) => {
    for (let size = Math.min(leftPart.length, head.length - shift); size >= 2; size -= 1) {
      const piece = head.slice(shift, shift + size);
      if (size >= minimum(piece, shift > 0 || leftPart !== tail) && leftPart.endsWith(piece))
        return shift + size;
    }
    return 0;
  };
  let cut = 0;
  for (let shift = 0; shift <= Math.min(3, head.length); shift += 1)
    cut = Math.max(cut, findCut(tail, shift));
  for (let skip = 1; !cut && skip <= Math.min(2, Math.max(0, tail.length - 2)); skip += 1)
    cut = findCut(tail.slice(0, tail.length - skip), 0);
  if (!cut) return right.text;
  return right.text
    .slice(ends[cut - 1] ?? 0)
    .replace(/^[\s，,。.、；;：:！？!?\-—·]+/u, "")
    .trim();
}

export function readable(words: Word[], offset: number): Segment[] {
  const result: Segment[] = [];
  let group: Word[] = [];
  const flush = (end: number) => {
    if (group.length) {
      const text = group
        .map((item) => item.word)
        .join("")
        .trim();
      const duration = end - group[0]!.start;
      const review =
        duration > 7
          ? "字幕超过 7 秒，请校对断句。"
          : text.length / duration > 12
            ? "字幕阅读速度过快，请校对时间。"
            : undefined;
      result.push({ start: offset + group[0]!.start, end: offset + end, text, review });
    }
    group = [];
  };
  for (const word of words) {
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end <= word.start)
      continue;
    const prev = group.at(-1);
    if (
      prev &&
      (word.start - prev.end > 0.7 ||
        group.map((w) => w.word).join("").length >= 22 ||
        word.end - group[0]!.start > 7)
    )
      flush(prev.end);
    group.push(word);
    if (/[。！？.!?]$/.test(word.word)) flush(word.end);
  }
  if (group.length) flush(group.at(-1)!.end);
  return result.filter((s) => s.text);
}

export const normalizePrompt = (value: string) =>
  String(value || "")
    .split(",")
    .map((i) => i.trim())
    .filter(Boolean)
    .join(", ")
    .slice(0, 200)
    .replace(/[\s,]+$/, "");

export function clipCues(cues: Segment[], batch: { start: number; end: number }): Segment[] {
  const limit = (value: number | undefined, fallback: number) =>
    Math.max(batch.start, Math.min(batch.end, round(value ?? fallback)));
  return cues.map((cue) => ({
    ...cue,
    start: limit(cue.start, batch.start),
    end: limit(cue.end, cue.start ?? batch.end),
  }));
}
