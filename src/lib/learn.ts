import { DefaultScheduler, type DefaultSchedulerCard } from "ts-fsrs";
import { z } from "zod";
import { db } from "./db";
import { chat, transcriptChunks } from "./model";
import { clock, parseClock } from "./subtitles";
import type { Episode, ModelConfig, Note, Quiz, StudyCard, Transcript } from "./types";

const DAY_MS = 86_400_000;
const FIRST_CAP: Partial<Record<1 | 2 | 3 | 4, number>> = { 2: 3, 3: 7, 4: 14 };
const questionSchema = z.object({
  prompt: z.string().min(3),
  options: z.tuple([z.string(), z.string(), z.string(), z.string()]),
  answer: z.number().int().min(0).max(3),
  explanation: z.string().min(1),
  start: z.number().nonnegative().optional(),
});
const cardSchema = z.object({
  front: z.string().min(2),
  back: z.string().min(1),
  start: z.number().nonnegative().optional(),
});
const cleanCell = (v: string) => v.replace(/[\t\r\n]+/g, " ").trim();

export function cardsTsv(cards: StudyCard[], episodes?: Episode[]): string {
  const epMap = episodes?.length ? new Map(episodes.map((e) => [e.id, e])) : null;
  return cards
    .map((card) => {
      const ep = epMap?.get(card.episodeId);
      const cols = [card.front, card.back];
      if (epMap)
        cols.push(
          ep ? `KeJiNote::${ep.courseTitle.replace(/\s+/g, "_")}::P${ep.page}` : "",
          ep
            ? `${ep.url}${card.start !== undefined ? `${ep.url.includes("?") ? "&" : "?"}t=${Math.floor(card.start)}` : ""}`
            : "",
        );
      return cols.map(cleanCell).join("\t");
    })
    .join("\n");
}

function parseArray(text: string): unknown[] {
  for (const src of [
    ...[...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]!),
    text,
  ]) {
    for (const m of src.matchAll(/\[\s*(?=\{)/g))
      for (let end = src.lastIndexOf("]"); end > m.index!; end = src.lastIndexOf("]", end - 1))
        try {
          const parsed = JSON.parse(src.slice(m.index!, end + 1));
          if (Array.isArray(parsed)) return parsed;
        } catch {}
  }
  throw new Error("模型没有返回 JSON 数组。");
}

function chunkMarkdown(markdown: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const p of markdown.split(/\n{2,}/)) {
    if (cur.length + p.length > maxChars && cur) {
      chunks.push(cur);
      cur = "";
    }
    cur += `${p}\n\n`;
  }
  return cur.trim() ? [...chunks, cur.trim()] : chunks;
}

function normalizeItem(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const o = { ...(raw as Record<string, unknown>) };
  const st =
    typeof o.start === "string"
      ? /^\d+(?:\.\d+)?$/.test(o.start.trim())
        ? Number(o.start)
        : parseClock(o.start)
      : o.start;
  if (typeof st === "number" && Number.isFinite(st) && st >= 0) o.start = Math.floor(st);
  else delete o.start;
  if (Array.isArray(o.options) && typeof o.answer === "string") {
    const t = o.answer.trim();
    const m = t.match(/^([A-Da-d])(?:[.)、:\s]|$)|^([0-3])$/);
    const idx = m
      ? m[1]
        ? m[1].toUpperCase().charCodeAt(0) - 65
        : Number(m[2])
      : o.options.findIndex((x) => String(x).trim() === t);
    if (idx >= 0 && idx < 4) o.answer = idx;
  }
  return o;
}

async function generateItems<T>(
  transcript: Transcript | undefined,
  config: ModelConfig,
  signal: AbortSignal,
  schema: z.ZodType<T>,
  kind: string,
  fields: string,
  minItems: number,
  maxItems: number,
  keyOf: (item: T) => string,
  note?: Note,
  duration?: number,
): Promise<T[]> {
  const maxChunk = Math.min(12000, config.contextTokens);
  const chunks = transcript?.segments.length
    ? transcriptChunks(transcript, maxChunk)
    : note?.markdown.trim()
      ? chunkMarkdown(note.markdown, maxChunk)
      : [];
  if (!chunks.length) throw new Error("请先准备文字稿或完成课程笔记。");
  const totalChars = chunks.reduce((s, item) => s + item.length, 0) || 1;
  const headings = (note?.markdown.match(/^#{2,3}\s+.+$/gm) || []).slice(0, 30).join("\n");
  const outline = headings ? `课程章节大纲：\n${headings}\n\n` : "";
  const candidates: T[] = [];
  const parallel = Math.max(1, config.parallel);
  for (let i = 0; i < chunks.length; i += parallel) {
    const res = await Promise.all(
      chunks.slice(i, i + parallel).map((source, offset) => {
        const sys = `根据课程素材生成 ${Math.max(1, Math.round((source.length / totalChars) * maxItems))} 个${kind}。${fields}只输出 JSON 数组。跳过片头寒暄与无意义过渡，时间 start 仅使用本段素材中的时间。`;
        return chat(
          config,
          sys,
          `任务：${sys}\n\n${outline}分段 ${i + offset + 1}/${chunks.length}：\n${source}`,
          signal,
        );
      }),
    );
    for (const r of res)
      candidates.push(...z.array(schema).min(1).parse(parseArray(r).map(normalizeItem)));
  }
  let items = candidates;
  if (chunks.length > 1) {
    const mergeSys = `合并以下按课程分段生成的候选${kind}，语义去重并确保课程前、中、后三段均衡覆盖，保留有依据的 start。输出 ${minItems}–${maxItems} 个${kind}，只输出 JSON 数组。${fields}`;
    const merged = await chat(
      config,
      mergeSys,
      `任务：${mergeSys}\n\n${duration ? `视频总长 ${clock(duration)}，` : ""}${outline}${JSON.stringify(candidates)}`,
      signal,
    );
    items = z.array(schema).min(minItems).parse(parseArray(merged).map(normalizeItem));
  }
  const seen = new Set<string>();
  const unique = items.filter((item) => {
    const k = keyOf(item)
      .replace(/[\s\p{P}]+/gu, "")
      .toLowerCase();
    return !!k && !seen.has(k) && !!seen.add(k);
  });
  return z
    .array(schema)
    .min(minItems)
    .parse(unique.length >= minItems ? unique : items)
    .slice(0, maxItems);
}

export async function generateQuiz(
  episodeId: string,
  transcript: Transcript | undefined,
  config: ModelConfig,
  signal: AbortSignal,
  note?: Note,
  duration?: number,
): Promise<Quiz> {
  const questions = await generateItems(
    transcript,
    config,
    signal,
    questionSchema,
    "单选题",
    '只输出合法 JSON 数组，格式：[{"prompt":"题干","options":["A","B","C","D"],"answer":0,"explanation":"含[mm:ss]的解析","start":12}]（answer 须为 0–3 整数，start 为整数秒）。覆盖概念辨析/机制理解（≥2题）、场景应用/排错（≥2题）与核心机制；干扰项须为常见易混误区且长度风格相近；严禁“素材中提到/本节课讲什么/第几章”或依赖未见画面的题目。',
    5,
    8,
    (q) => q.prompt,
    note,
    duration,
  );
  const quiz: Quiz = {
    id: crypto.randomUUID(),
    episodeId,
    questions: questions.map((item) => ({ ...item, id: crypto.randomUUID() })),
    answers: {},
    firstAnswers: {},
    updatedAt: Date.now(),
  };
  signal.throwIfAborted();
  await db.transaction("rw", db.quizzes, async () => {
    await db.quizzes.where("episodeId").equals(episodeId).delete();
    await db.quizzes.put(quiz);
  });
  return quiz;
}

export const isNoteComplete = (n: Note) =>
  !n.deleted && n.state === "done" && n.markdown.trim().length > 0;

export function isStableCard(card: StudyCard): boolean {
  const s = (card.state || {}) as { stability?: number; scheduledDays?: number };
  return (s.stability ?? 0) >= 21 || (s.scheduledDays ?? 0) >= 21;
}

export function quizSummary(quiz: Quiz | undefined) {
  if (!quiz?.questions.length) return undefined;
  const base = quiz.firstAnswers ?? quiz.answers;
  const answered = Object.keys(base).length;
  const correct = quiz.questions.filter((q) => base[q.id] === q.answer).length;
  return { answered, total: quiz.questions.length, correct };
}

export function isEpisodeMastered(epId: string, notes: Note[], quizzes: Quiz[]): boolean {
  if (notes.some((n) => !n.deleted && n.episodeId === epId && n.mark === "mastered")) return true;
  const summary = quizSummary(quizzes.find((q) => q.episodeId === epId));
  return !!summary && summary.answered === summary.total && summary.correct / summary.total >= 0.8;
}

const getScheduler = (retention = 0.9) =>
  DefaultScheduler({ desiredRetention: retention, enableFuzz: true });

function buildCard(
  scheduler: Awaited<ReturnType<typeof DefaultScheduler>>,
  episodeId: string,
  now: Date,
  front: string,
  back: string,
  start?: number,
  sourceId?: string,
): StudyCard {
  return {
    id: crypto.randomUUID(),
    episodeId,
    front: front.trim(),
    back: back.trim(),
    ...(start !== undefined && Number.isFinite(start) && start >= 0
      ? { start: Math.floor(start) }
      : {}),
    ...(sourceId ? { sourceId } : {}),
    dueAt: now.getTime(),
    createdAt: now.getTime(),
    state: scheduler.newCard({ now }),
  };
}

export async function generateCards(
  episodeId: string,
  transcript: Transcript | undefined,
  config: ModelConfig,
  signal: AbortSignal,
  append = false,
  note?: Note,
  retention = 0.9,
  duration?: number,
): Promise<StudyCard[]> {
  const cards = await generateItems(
    transcript,
    config,
    signal,
    cardSchema,
    "记忆闪卡",
    '只输出合法 JSON 数组，格式：[{"front":"问题或挖空","back":"简洁准确答案","start":12}]。遵循最小信息原则，可混合问答卡与挖空卡（用 ___ 挖空关键命令/寄存器/参数），每张只考一个核心点；严禁开场寒暄或位置提问。',
    6,
    12,
    (c) => c.front,
    note,
    duration,
  );
  const scheduler = await getScheduler(retention);
  const now = new Date();
  const records = cards.map((item) =>
    buildCard(scheduler, episodeId, now, item.front, item.back, item.start),
  );
  signal.throwIfAborted();
  await db.transaction("rw", db.cards, async () => {
    const removed = append
      ? []
      : (await db.cards.where("episodeId").equals(episodeId).toArray())
          .filter((c) => !c.deleted)
          .map((c) => ({ ...c, deleted: true }));
    await db.cards.bulkPut([...removed, ...records]);
  });
  return records;
}

export async function createCard(
  episodeId: string,
  front: string,
  back: string,
  start?: number,
  retention = 0.9,
  sourceId?: string,
): Promise<StudyCard> {
  const card = buildCard(
    await getScheduler(retention),
    episodeId,
    new Date(),
    front,
    back,
    start,
    sourceId,
  );
  await db.cards.put(card);
  return card;
}

export const answerQuestion = (quizId: string, questionId: string, choice: number) =>
  submitQuizAnswers(quizId, { [questionId]: choice });

export async function submitQuizAnswers(
  quizId: string,
  choices: Record<string, number>,
): Promise<void> {
  const entries = Object.entries(choices);
  if (!entries.length || entries.some(([, c]) => !Number.isInteger(c) || c < 0 || c > 3))
    throw new Error("答案无效。");
  await db.quizzes
    .where("id")
    .equals(quizId)
    .modify((quiz) => {
      const first = { ...(quiz.firstAnswers ?? quiz.answers) };
      for (const [id, c] of entries) if (first[id] === undefined) first[id] = c;
      quiz.answers = { ...quiz.answers, ...choices };
      quiz.firstAnswers = first;
      quiz.updatedAt = Date.now();
    });
}

export async function scheduleNext(
  card: StudyCard,
  grade: 1 | 2 | 3 | 4,
  retention = 0.9,
  now = new Date(),
): Promise<DefaultSchedulerCard> {
  const s = card.state as DefaultSchedulerCard;
  const prev: DefaultSchedulerCard = {
    ...s,
    dueAt: new Date(s.dueAt as unknown as string),
    lastReviewAt: s.lastReviewAt ? new Date(s.lastReviewAt as unknown as string) : null,
  };
  const scheduler = await getScheduler(retention);
  const next = { ...scheduler.review({ card: prev, grade, now }).card };
  const cap = prev.reps === 0 ? FIRST_CAP[grade] : undefined;
  if (cap && (next.dueAt.getTime() - now.getTime() > cap * DAY_MS || next.scheduledDays > cap)) {
    next.dueAt = new Date(now.getTime() + cap * DAY_MS);
    next.scheduledDays = cap;
  }
  if (next.dueAt.getTime() - now.getTime() >= 12 * 3_600_000) {
    const dayStart = new Date(next.dueAt);
    dayStart.setHours(4, 0, 0, 0);
    if (dayStart.getTime() <= now.getTime()) dayStart.setDate(dayStart.getDate() + 1);
    next.dueAt = dayStart;
    next.scheduledDays = Math.max(
      next.scheduledDays,
      Math.round(((dayStart.getTime() - now.getTime()) / DAY_MS) * 100) / 100,
    );
  }
  return next;
}

const formatInterval = (ms: number) =>
  ms < 60_000
    ? "< 1 分钟"
    : ms < 3_600_000
      ? `${Math.max(1, Math.round(ms / 60_000))} 分钟`
      : ms < DAY_MS
        ? `${Math.max(1, Math.round(ms / 3_600_000))} 小时`
        : Math.max(1, Math.round(ms / DAY_MS)) >= 30
          ? `${Math.round(Math.round(ms / DAY_MS) / 30)} 个月`
          : `${Math.max(1, Math.round(ms / DAY_MS))} 天`;

export async function previewIntervals(
  card: StudyCard,
  retention = 0.9,
): Promise<Record<1 | 2 | 3 | 4, string>> {
  const now = new Date();
  const entries = await Promise.all(
    ([1, 2, 3, 4] as const).map(async (g) => [
      g,
      formatInterval((await scheduleNext(card, g, retention, now)).dueAt.getTime() - now.getTime()),
    ]),
  );
  return Object.fromEntries(entries) as Record<1 | 2 | 3 | 4, string>;
}

export async function reviewCard(
  cardId: string,
  rating: 1 | 2 | 3 | 4,
  retention = 0.9,
): Promise<StudyCard> {
  return db.transaction("rw", db.cards, db.reviews, async () => {
    const card = await db.cards.get(cardId);
    if (!card) throw new Error("闪卡不存在。");
    const now = new Date();
    const next = await scheduleNext(card, rating, retention, now);
    const updated: StudyCard = { ...card, state: next, dueAt: next.dueAt.getTime() };
    await db.cards.put(updated);
    await db.reviews.put({ id: crypto.randomUUID(), cardId, at: now.getTime(), rating });
    return updated;
  });
}

export function recallFeedback(
  draft: string,
  answer: string,
): { matched: string[]; missed: string[]; score: number } {
  const ascii = answer.match(/[A-Za-z0-9_./=-]{2,}/g) || [];
  const cjk = answer
    .replace(/\[\d+(?::\d{2}){1,2}\]/g, "")
    .split(/[\s\p{P}，。；：！？、的了是在和与把从到将也就而或及被用对]+/u)
    .filter((w) => w.length >= 2 && /[\p{Script=Han}]/u.test(w));
  const terms = [...new Set([...ascii, ...cjk])].slice(0, 8);
  const norm = draft.toLowerCase();
  const hasTerm = (t: string) => {
    const low = t.toLowerCase();
    if (norm.includes(low)) return true;
    if (low.length < 4 || !/[\p{Script=Han}]/u.test(low)) return false;
    const bg = Array.from({ length: low.length - 1 }, (_, i) => low.slice(i, i + 2));
    return bg.filter((b) => norm.includes(b)).length >= Math.ceil(bg.length * 0.6);
  };
  const matched = terms.filter(hasTerm);
  const missed = terms.filter((t) => !hasTerm(t));
  return {
    matched,
    missed,
    score: terms.length ? Math.round((matched.length / terms.length) * 100) : 100,
  };
}
