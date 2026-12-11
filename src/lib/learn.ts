import { DefaultScheduler, type DefaultSchedulerCard } from "ts-fsrs";
import { z } from "zod";
import { db } from "./db";
import { chat } from "./llm";
import { transcriptChunks } from "./markdown";
import { clock, parseClock } from "./subtitles";
import type { Episode, ModelConfig, Note, Quiz, StudyCard, Transcript } from "./types";

const DAY_MS = 86_400_000;
type Grade = 1 | 2 | 3 | 4;
const GRADES = [1, 2, 3, 4] as const;
const FIRST_CAP: Partial<Record<Grade, number>> = { 2: 3, 3: 7, 4: 14 };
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
const norm = (s: string) => s.replace(/[\s\p{P}]+/gu, "").toLowerCase();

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
  // 已完成的笔记经过校对与提炼，优先作为出题/出卡的事实源；ASR 原文只做兜底
  // prettier-ignore
  const chunks = note?.markdown.trim() ? chunkMarkdown(note.markdown, maxChunk)
    : transcript?.segments.length ? transcriptChunks(transcript, maxChunk) : [];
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
  // 元问题不考知识点；___ 前后无可定位区分词的模糊空无法作答：都丢弃
  const META = /本节课|本讲|这节课|第几讲|第几章|主要讲什么|什么位置|课程安排/;
  // prettier-ignore
  const vagueBlank = (s: string) => s.includes("___") &&
    norm(s.replace(/_{3,}/g, "").replace(/是什么|什么是|的作用|指的是|请问|下列|关于|填空/g, "")).length < 4;
  // prettier-ignore
  const unique = items.filter((item) => {
    const k = norm(keyOf(item));
    const t = keyOf(item);
    return !!k && !META.test(t) && !vagueBlank(t) && !seen.has(k) && !!seen.add(k);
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
  // 答案位置均衡：多数模型偏爱固定选项位，按出现次数最少的位置轮转重排
  const answerCount = [0, 0, 0, 0];
  for (const q of questions) {
    const t = answerCount.indexOf(Math.min(...answerCount));
    [q.options[q.answer], q.options[t]] = [q.options[t]!, q.options[q.answer]!];
    q.answer = t;
    answerCount[t]! += 1;
  }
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

// 复习时按卡片时间点回查笔记小节：取该时间点前最近一个小节，给 2–3 段上下文
export function noteContext(notes: Note[], episodeId: string, start?: number) {
  const mine = notes.filter((n) => n.episodeId === episodeId && isNoteComplete(n));
  const note = mine.find((n) => n.kind === "detailed") || mine[0];
  if (!note || start === undefined) return undefined;
  // 小节正文按标题切分；时间戳常在正文而非标题，两处都参与定位
  const parts = note.markdown.split(/^(?=#{2,3}\s)/m);
  // prettier-ignore
  const stamps = (s: string) => [...s.matchAll(/\[\d+(?::\d{2}){1,2}\]/g)].map((m) => parseClock(m[0])!);
  let section: string | undefined;
  for (const p of parts) {
    const times = stamps(p);
    if (times.length && Math.min(...times) <= start) section = p;
    else if (times.length) break;
  }
  if (!section) return undefined;
  // prettier-ignore
  const body = section.split(/\n{2,}/).slice(1, 4).join("\n\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "").trim().slice(0, 400);
  // prettier-ignore
  const heading = section.split("\n")[0]!.replace(/^#+\s+/, "").trim();
  return body ? { heading, body } : undefined;
}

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

export const groupByEpisode = <T extends { episodeId: string }>(list: T[]) => {
  const map = new Map<string, T[]>();
  for (const item of list) {
    const bucket = map.get(item.episodeId);
    if (bucket) bucket.push(item);
    else map.set(item.episodeId, [item]);
  }
  return map;
};

// prettier-ignore
export function isMasteredBy(epNotes: Note[], quiz: Quiz | undefined, epCards: StudyCard[] = []): boolean {
  if (epNotes.some((n) => !n.deleted && n.mark === "mastered")) return true;
  const summary = quizSummary(quiz);
  if (!summary || summary.answered !== summary.total || summary.correct / summary.total < 0.8)
    return false;
  // 首测达标只是候选：还需延迟证据（任意卡隔日复习成功），防止当场流畅错觉
  // prettier-ignore
  return epCards.some((c) => {
    const s = (c.state || {}) as { reps?: number; lastReviewAt?: string | number | Date };
    return !c.deleted && (s.reps ?? 0) >= 2 && !!s.lastReviewAt &&
      new Date(s.lastReviewAt).getTime() - (c.createdAt ?? 0) >= DAY_MS;
  });
};

type Scheduler = Awaited<ReturnType<typeof getScheduler>>;

const getScheduler = (retention = 0.9) =>
  DefaultScheduler({ desiredRetention: retention, enableFuzz: true });

function buildCard(
  scheduler: Scheduler,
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
  return db.transaction("rw", db.cards, async () => {
    // prettier-ignore
    const all = await db.cards.where("episodeId").equals(episodeId).toArray();
    const existing = all.filter((c) => !c.deleted);
    // 追加模式跨批去重：同一事实不再重复建卡
    const known = new Set(existing.map((c) => norm(c.front)));
    const fresh = append ? records.filter((c) => !known.has(norm(c.front))) : records;
    const removed = append ? [] : existing.map((c) => ({ ...c, deleted: true }));
    await db.cards.bulkPut([...removed, ...fresh]);
    return fresh;
  });
}

// 重置记忆进度：保留卡面内容，按新卡重新排期；历史评分记录一并清除
export async function resetCard(cardId: string, retention = 0.9): Promise<void> {
  const now = new Date();
  await db.transaction("rw", db.cards, db.reviews, async () => {
    const card = await db.cards.get(cardId);
    if (!card) throw new Error("闪卡不存在。");
    const state = (await getScheduler(retention)).newCard({ now });
    // prettier-ignore
    await db.cards.put({ ...card, state, dueAt: now.getTime(), suspended: false });
    await db.reviews.where("cardId").equals(cardId).delete();
  });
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
  grade: Grade,
  retention = 0.9,
  now = new Date(),
): Promise<DefaultSchedulerCard> {
  return nextCard(await getScheduler(retention), card, grade, now);
}

function nextCard(
  scheduler: Scheduler,
  card: StudyCard,
  grade: Grade,
  now: Date,
): DefaultSchedulerCard {
  const s = card.state as DefaultSchedulerCard;
  const prev: DefaultSchedulerCard = {
    ...s,
    dueAt: new Date(s.dueAt as unknown as string),
    lastReviewAt: s.lastReviewAt ? new Date(s.lastReviewAt as unknown as string) : null,
  };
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
): Promise<Record<Grade, string>> {
  const scheduler = await getScheduler(retention);
  const now = new Date();
  const entries = await Promise.all(
    GRADES.map(async (g) => [
      g,
      formatInterval(nextCard(scheduler, card, g, now).dueAt.getTime() - now.getTime()),
    ]),
  );
  return Object.fromEntries(entries) as Record<Grade, string>;
}

export async function reviewCard(
  cardId: string,
  rating: Grade,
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
