import { DefaultScheduler, type DefaultSchedulerCard } from "ts-fsrs";
import { z } from "zod";
import { db } from "./db";
import { chat, transcriptChunks } from "./model";
import type { ModelConfig, Quiz, StudyCard, Transcript } from "./types";

const questionSchema = z.object({ prompt: z.string().min(3), options: z.tuple([z.string(), z.string(), z.string(), z.string()]), answer: z.number().int().min(0).max(3), explanation: z.string().min(1), start: z.number().nonnegative().optional() });
const cardSchema = z.object({ front: z.string().min(2), back: z.string().min(1), start: z.number().nonnegative().optional() });

export const cardsTsv = (cards: Pick<StudyCard, "front" | "back">[]): string =>
  cards.map(({ front, back }) => [front, back].map((v) => v.replace(/[\t\r\n]+/g, " ").trim()).join("\t")).join("\n");

function parseArray(text: string): unknown[] {
  const sources = [...[...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]!), text];
  for (const source of sources) {
    for (const match of source.matchAll(/\[\s*(?=\{)/g)) {
      for (let end = source.lastIndexOf("]"); end > match.index!; end = source.lastIndexOf("]", end - 1)) {
        try { const parsed = JSON.parse(source.slice(match.index!, end + 1)); if (Array.isArray(parsed)) return parsed; } catch {}
      }
    }
  }
  throw new Error("模型没有返回 JSON 数组。");
}

async function generateItems<T>(transcript: Transcript, config: ModelConfig, signal: AbortSignal, schema: z.ZodType<T>, kind: string, fields: string, minItems: number, maxItems: number): Promise<T[]> {
  const chunks = transcriptChunks(transcript, Math.min(12000, config.contextTokens));
  if (!chunks.length) throw new Error("文字稿没有可用内容。");
  const count = Math.ceil(minItems / chunks.length), candidates: T[] = [], parallel = Math.max(1, config.parallel);
  for (let index = 0; index < chunks.length; index += parallel) {
    const results = await Promise.all(chunks.slice(index, index + parallel).map((source, offset) =>
      chat(config, `根据课程素材生成 ${count} 个${kind}。${fields}只输出 JSON 数组。时间 start 仅使用本段素材中的时间。`, `课程分段 ${index + offset + 1}/${chunks.length}：\n${source}`, signal),
    ));
    for (const result of results) candidates.push(...z.array(schema).min(1).parse(parseArray(result)));
  }
  if (chunks.length === 1) return z.array(schema).min(minItems).parse(candidates).slice(0, maxItems);
  const merged = await chat(config, `合并以下按课程分段生成的候选${kind}，去重并覆盖课程前后内容，保留有依据的 start。输出 ${minItems}–${maxItems} 个${kind}，只输出 JSON 数组。${fields}`, JSON.stringify(candidates), signal);
  return z.array(schema).min(minItems).parse(parseArray(merged)).slice(0, maxItems);
}

export async function generateQuiz(episodeId: string, transcript: Transcript, config: ModelConfig, signal: AbortSignal): Promise<Quiz> {
  const questions = await generateItems(
    transcript, config, signal, questionSchema, "单选题",
    "只输出合法 JSON 数组，不要 Markdown 表格或解释文字。格式示例：[{\"prompt\":\"题干\",\"options\":[\"选项A\",\"选项B\",\"选项C\",\"选项D\"],\"answer\":0,\"explanation\":\"解析\",\"start\":12}]。每项含 prompt、四个 options 字符串、0–3 的整数 answer、explanation 和有依据时的 start 秒数。答案必须能从素材判断。",
    5, 8,
  );
  const quiz = { id: crypto.randomUUID(), episodeId, questions: questions.map((item) => ({ ...item, id: crypto.randomUUID() })), answers: {}, updatedAt: Date.now() };
  signal.throwIfAborted();
  await db.quizzes.put(quiz);
  return quiz;
}

export async function generateCards(episodeId: string, transcript: Transcript, config: ModelConfig, signal: AbortSignal, append = false): Promise<StudyCard[]> {
  const cards = await generateItems(
    transcript, config, signal, cardSchema, "问答闪卡",
    "只输出合法 JSON 数组，不要 Markdown 表格或解释文字。格式示例：[{\"front\":\"问题\",\"back\":\"答案\",\"start\":12}]。每项含 front、back 和有依据时的 start 秒数。每张卡只考一个知识点。",
    6, 12,
  );
  const scheduler = await DefaultScheduler(), now = new Date();
  const records = cards.map((item) => ({ ...item, id: crypto.randomUUID(), episodeId, dueAt: now.getTime(), state: scheduler.newCard({ now }) }));
  signal.throwIfAborted();
  await db.transaction("rw", db.cards, async () => {
    const removed = append ? [] : (await db.cards.where("episodeId").equals(episodeId).toArray()).filter((card) => !card.deleted).map((card) => ({ ...card, deleted: true }));
    await db.cards.bulkPut([...removed, ...records]);
  });
  return records;
}

export async function answerQuestion(quizId: string, questionId: string, choice: number): Promise<void> {
  if (!Number.isInteger(choice) || choice < 0 || choice > 3) throw new Error("答案无效。");
  await db.quizzes.where("id").equals(quizId).modify((quiz) => { quiz.answers = { ...quiz.answers, [questionId]: choice }; quiz.updatedAt = Date.now(); });
}

function restoreCardState(card: StudyCard): DefaultSchedulerCard {
  const stored = card.state as DefaultSchedulerCard;
  return { ...stored, dueAt: new Date(stored.dueAt as unknown as string), lastReviewAt: stored.lastReviewAt ? new Date(stored.lastReviewAt as unknown as string) : null };
}

function formatInterval(ms: number): string {
  if (ms < 60_000) return "< 1 分钟";
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
  if (ms < 86_400_000) return `${Math.max(1, Math.round(ms / 3_600_000))} 小时`;
  const days = Math.max(1, Math.round(ms / 86_400_000));
  return days >= 30 ? `${Math.round(days / 30)} 个月` : `${days} 天`;
}

export async function previewIntervals(card: StudyCard): Promise<Record<1 | 2 | 3 | 4, string>> {
  const scheduler = await DefaultScheduler(), now = new Date(), restored = restoreCardState(card);
  return Object.fromEntries(([1, 2, 3, 4] as const).map((grade) => [grade, formatInterval(scheduler.review({ card: restored, grade, now }).card.dueAt.getTime() - now.getTime())])) as Record<1 | 2 | 3 | 4, string>;
}

export async function reviewCard(cardId: string, rating: 1 | 2 | 3 | 4): Promise<void> {
  const scheduler = await DefaultScheduler();
  await db.transaction("rw", db.cards, db.reviews, async () => {
    const card = await db.cards.get(cardId);
    if (!card) throw new Error("闪卡不存在。");
    const now = new Date(), result = scheduler.review({ card: restoreCardState(card), grade: rating, now });
    await db.cards.put({ ...card, state: result.card, dueAt: result.card.dueAt.getTime() });
    await db.reviews.put({ id: crypto.randomUUID(), cardId, at: now.getTime(), rating });
  });
}
