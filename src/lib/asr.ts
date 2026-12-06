import type { AsrConfig, Segment } from "./types";
import type { AudioBatch } from "./media";
import { dataUrl, wav } from "./media";

type Word = { start: number; end: number; word: string };
type Payload = {
  message?: { content?: string | ({ text?: unknown } | null)[] };
  choices?: { message?: { content?: string | ({ text?: unknown } | null)[] } }[];
  language?: string;
  text?: string;
  words?: Word[];
  segments?: { start: number; end: number; text: string }[];
  error?: { message?: string } | string;
};
export type AsrResult = { text: string; language: string; cues: Segment[] };

const round = (value: number) => Math.round(value * 100) / 100;
const joined = (value: string | ({ text?: unknown } | null)[]) =>
  Array.isArray(value)
    ? value.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("")
    : value;

export function asrText(value: string): { text: string; language: string } {
  const clean = String(value || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\|im_end\|>/g, "")
    .trim();
  const found = clean.match(/^(?:language\s+([^\n<]+?)\s*)?<asr_text>([\s\S]*)$/i);
  if (!found) return { text: clean, language: "" };
  const language = String(found[1] || "").trim();
  return { text: String(found[2] || "").trim(), language: /^none$/i.test(language) ? "" : language };
}

export const cleanAsrText = (value: string | ({ text?: unknown } | null)[]) =>
  asrText(joined(value)).text;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const chars = (value: string) =>
  (value.match(CJK)?.length || 0) +
  (value.replace(CJK, " ").match(/[A-Za-z0-9]+(?:[._'/-][A-Za-z0-9]+)*/g)?.length || 0) * 1.4;
const join = (left: string, right: string) =>
  /[A-Za-z0-9.!?]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? `${left} ${right}` : `${left}${right}`;

function clauses(value: string): string[] {
  const closing = new Set(["”", "’", "」", "』", "）", ")"]);
  const result: string[] = [];
  let cursor = 0;
  let index = 0;
  const push = (end: number) => {
    const clause = value.slice(cursor, end).trim();
    if (clause) result.push(clause);
    for (index = end; index < value.length && value[index] === " "; index += 1);
    cursor = index;
  };
  while (index < value.length) {
    const char = value[index];
    if (/[。！？；]/.test(char!)) {
      let end = index + 1;
      while (end < value.length && /[。！？；]/.test(value[end]!)) end += 1;
      while (end < value.length && closing.has(value[end]!)) end += 1;
      push(end);
      continue;
    }
    if (char === "!" || char === "?") {
      let end = index + 1;
      while (end < value.length && (value[end] === "!" || value[end] === "?")) end += 1;
      while (end < value.length && closing.has(value[end]!)) end += 1;
      if (end === value.length || value[end] === " ") {
        push(end);
        continue;
      }
    }
    if (char === ".") {
      const before = index > 0 ? value[index - 1]! : "";
      const after = index + 1 < value.length ? value[index + 1]! : "";
      const glued = before === "." || after === "." || /[\dA-Za-z]/.test(after);
      const abbreviation = index >= 2 && value[index - 2] === "." && /[A-Za-z]/.test(before);
      if (!glued && !abbreviation) {
        let end = index + 1;
        while (end < value.length && closing.has(value[end]!)) end += 1;
        if (end === value.length || value[end] === " ") {
          push(end);
          continue;
        }
      }
    }
    index += 1;
  }
  const rest = value.slice(cursor).trim();
  if (rest) result.push(rest);
  return result;
}

function splitLong(clause: string): string[] {
  const total = chars(clause);
  if (total <= 42) return [clause];
  let cut = 0;
  let best = Infinity;
  for (let index = 0; index < clause.length; index += 1) {
    if (!/[，,、：:]/.test(clause[index]!)) continue;
    const head = clause.slice(0, index + 1).trim();
    const tail = clause.slice(index + 1).trim();
    const headChars = chars(head);
    if (headChars < 16 || chars(tail) < 16) continue;
    const distance = Math.abs(headChars - total / 2);
    if (distance < best) {
      best = distance;
      cut = index + 1;
    }
  }
  if (!cut) return [clause];
  return [...splitLong(clause.slice(0, cut).trim()), ...splitLong(clause.slice(cut).trim())];
}

export function sentences(value: string, start: number, end: number): Segment[] {
  const clean = String(value || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const from = Math.max(0, Number(start) || 0);
  const to = Math.max(from, Number(end) || from);
  const span = to - from;
  const length = chars(clean);
  if (span <= 4 || length < 20) return [{ start: round(from), end: round(to), text: clean }];
  const merged: string[] = [];
  for (const clause of clauses(clean)) {
    const previous = merged.at(-1);
    if (previous && (chars(previous) < 8 || chars(clause) < 8))
      merged[merged.length - 1] = join(previous, clause);
    else merged.push(clause);
  }
  const total = merged.reduce((sum, item) => sum + chars(item), 0) || length;
  const parts = merged.flatMap((clause) => {
    const size = chars(clause);
    return size > 42 && total > 0 && (size / total) * span > 8 ? splitLong(clause) : [clause];
  });
  if (parts.length <= 1) return [{ start: round(from), end: round(to), text: parts[0] || clean }];
  const weights = parts.map(chars);
  const sum = weights.reduce((left, right) => left + right, 0);
  const result: Segment[] = [];
  let cursor = from;
  parts.forEach((part, index) => {
    const begin = index === 0 ? from : cursor;
    const share = sum > 0 ? weights[index]! / sum : 1 / parts.length;
    const limit = index === parts.length - 1 ? to : Math.min(to, begin + span * share);
    result.push({ start: round(begin), end: round(Math.max(begin, limit)), text: part });
    cursor = limit;
  });
  return result;
}

const minimum = (value: string, inside: boolean) =>
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value)
    ? inside ? 3 : 2
    : inside ? 6 : 5;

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
      if (size >= minimum(piece, shift > 0 || leftPart !== tail) && leftPart.endsWith(piece)) return shift + size;
    }
    return 0;
  };
  let cut = 0;
  for (let shift = 0; shift <= Math.min(3, head.length); shift += 1)
    cut = Math.max(cut, findCut(tail, shift));
  for (let skip = 1; !cut && skip <= Math.min(2, Math.max(0, tail.length - 2)); skip += 1)
    cut = findCut(tail.slice(0, tail.length - skip), 0);
  if (!cut) return right.text;
  return right.text.slice(ends[cut - 1] ?? 0).replace(/^[\s，,。.、；;：:！？!?\-—·]+/u, "").trim();
}

function readable(words: Word[], offset: number): Segment[] {
  const result: Segment[] = [];
  let group: Word[] = [];
  const flush = (end: number) => {
    if (group.length) {
      const text = group.map((item) => item.word).join("").trim();
      const duration = end - group[0]!.start;
      const review = duration > 7
        ? "字幕超过 7 秒，请校对断句。"
        : text.length / duration > 12
          ? "字幕阅读速度过快，请校对时间。"
          : undefined;
      result.push({
        start: offset + group[0]!.start,
        end: offset + end,
        text,
        review,
      });
    }
    group = [];
  };
  for (const word of words) {
    if (
      !Number.isFinite(word.start) ||
      !Number.isFinite(word.end) ||
      word.end <= word.start
    )
      continue;
    const previous = group.at(-1);
    if (
      previous &&
      (word.start - previous.end > 0.7 ||
        group.map((item) => item.word).join("").length >= 22 ||
        word.end - group[0]!.start > 7)
    ) {
      flush(previous.end);
    }
    group.push(word);
    if (/[。！？.!?]$/.test(word.word)) flush(word.end);
  }
  if (group.length) flush(group.at(-1)!.end);
  return result.filter((segment) => segment.text);
}

const normalizePrompt = (value: string) =>
  String(value || "").split(",").map((item) => item.trim()).filter(Boolean).join(", ").slice(0, 200).replace(/[\s,]+$/, "");

export async function transcribe(
  batch: AudioBatch,
  config: AsrConfig,
  signal: AbortSignal,
): Promise<AsrResult> {
  if (!config.url || !config.model) throw new Error("请先配置 ASR 服务地址和模型 ID。");
  const path = new URL(config.url).pathname;
  const ollama = /\/api\/chat\/?$/i.test(path);
  const chat = /\/chat\/completions\/?(?:[?#]|$)/i.test(config.url);
  const offset = batch.from ?? batch.start;
  const prompt = normalizePrompt(config.glossary);
  const maxTokens = Math.max(96, Math.min(1024, Math.ceil((batch.pcm.length / 16000) * 12)));
  if (ollama || chat) {
    const attachment = (await dataUrl(wav(batch.pcm))).split(",")[1]!;
    const response = await fetch(config.url, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
      },
      body: JSON.stringify(
        ollama
          ? {
              model: config.model,
              stream: false,
              keep_alive: "10m",
              options: { temperature: 0, num_predict: maxTokens },
              messages: [
                ...(prompt ? [{ role: "system", content: prompt }] : []),
                { role: "user", content: "", images: [attachment] },
              ],
            }
          : {
              model: config.model,
              stream: false,
              temperature: 0,
              max_tokens: maxTokens,
              messages: [
                ...(prompt ? [{ role: "system", content: prompt }] : []),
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
            },
      ),
    });
    const payload = (await response.json().catch(() => null)) as Payload | null;
    if (!response.ok) {
      if (response.status === 403 && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(config.url))
        throw new Error("Ollama 拒绝了浏览器扩展请求（HTTP 403）。请设置环境变量 OLLAMA_ORIGINS=* 后重启 Ollama。");
      const reason = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
      throw new Error(`语音识别接口错误：${reason || `HTTP ${response.status}`}`);
    }
    const content = ollama ? payload?.message?.content : payload?.choices?.[0]?.message?.content;
    if (content === undefined) throw new Error("服务已响应，但返回格式不符合预期（缺少 message 或 choices 字段）。");
    return { ...asrText(joined(content)), cues: [] };
  }
  const form = new FormData();
  form.set("model", config.model);
  form.set("file", wav(batch.pcm), "audio.wav");
  form.set("response_format", "verbose_json");
  ["segment", "word"].forEach((value) => form.append("timestamp_granularities[]", value));
  if (prompt) form.set("prompt", prompt);
  const send = () => fetch(config.url, {
    method: "POST",
    body: form,
    signal,
    headers: config.key ? { Authorization: `Bearer ${config.key}` } : undefined,
  });
  let response = await send();
  if (!response.ok && [400, 422, 500].includes(response.status)) {
    form.delete("timestamp_granularities[]");
    ["segment", "word"].forEach((value) => form.append("timestamp_granularities", value));
    response = await send();
    if (!response.ok) {
      form.delete("timestamp_granularities");
      form.append("timestamp_granularities", "segment");
      response = await send();
    }
  }
  if (!response.ok)
    throw new Error(
      `ASR 请求失败：HTTP ${response.status} ${String(await response.text()).slice(0, 300)}`,
    );
  const data = (await response.json()) as Payload;
  const language = data.language || "";
  if (data.words?.length)
    return { text: cleanAsrText(data.text || ""), language, cues: readable(data.words, offset) };
  const cues = data.segments
    ?.map(({ start, end, text }) => ({
      start: offset + start,
      end: offset + end,
      text: cleanAsrText(text),
      review: "句级时间戳未完成字词对齐，需校对。",
    }))
    .filter((item) => item.text);
  if (cues?.length) return { text: cleanAsrText(data.text || ""), language, cues };
  return { text: cleanAsrText(data.text || ""), language, cues: [] };
}
