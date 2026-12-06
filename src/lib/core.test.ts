import "fake-indexeddb/auto";
import Dexie from "dexie";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, pruneWorkspaces, saveNote } from "./db";
import { capture, importSnapshot } from "./backup";
import {
  exportSubtitle,
  formatInlineTranscript,
  markSubtitleOverlaps,
  parseSubtitle,
  parseInlineTranscript,
  validateCues,
} from "./subtitles";
import { merge, syncWebdav } from "./sync";
import { generateCards, generateQuiz, reviewCard } from "./learn";
import { asrText, cleanAsrText, dedupeTranscriptOverlap, sentences, transcribe } from "./asr";
import { getEpisode } from "./bilibili";
import { DefaultScheduler } from "ts-fsrs";
import type { Episode, Job, Note, Transcript } from "./types";
import { chat, transcriptChunks } from "./model";
import { missingEpisodes } from "./batch";

const makeNote = (id: string, markdown = "正文", revision = 1): Note => ({
  id,
  episodeId: "e",
  kind: "detailed",
  title: "笔记",
  markdown,
  state: "done",
  revision,
  updatedAt: 0,
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await db.delete();
  await db.open();
});

it("学习资料分段保留文字稿首尾内容", () => {
  const chunks = transcriptChunks(
    { segments: ["首", "中", "尾"].map((text) => ({ text })) } as Transcript,
    1,
  ).join("");
  expect(chunks.replaceAll("\n", "")).toContain("首中尾");
});

it("批量生成跳过已完成笔记和活动任务，但不跳过失败空笔记", () => {
  const course: Episode = { id: "BV1:11", bvid: "BV1", cid: 11, page: 1, title: "课程", courseTitle: "课程", duration: 60, pages: [{ cid: 11, page: 1, title: "第一节", duration: 60 }, { cid: 22, page: 2, title: "第二节", duration: 70 }, { cid: 33, page: 3, title: "第三节", duration: 80 }], url: "https://www.bilibili.com/video/BV1/?p=1" };
  const active: Job = { id: "j", kind: "note", episodeId: "BV1:22", state: "queued", stage: "排队中", completed: 0, total: 0, createdAt: 0, updatedAt: 0 };
  expect(missingEpisodes(course, [{ ...makeNote("n", "正文", 1), episodeId: "BV1:11" }], [active]).map(({ id, title, duration, url }) => ({ id, title, duration, url }))).toEqual([{ id: "BV1:33", title: "第三节", duration: 80, url: "https://www.bilibili.com/video/BV1/?p=3" }]);
  expect(missingEpisodes(course, [{ ...makeNote("n2", "", 1), episodeId: "BV1:11", state: "partial" }], [active]).map((item) => item.id)).toEqual(["BV1:11", "BV1:33"]);
});

it("生成模型补全 chat 路径、解析 SSE 流并重试一次空回复", async () => {
  const sse = "data: {\"choices\":[{\"delta\":{\"content\":\"\",\"reasoning_content\":\"想\"},\"index\":0}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\",\"index\":0}]}\n\ndata: [DONE]\n\n";
  const request = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "" } }] })))
    .mockResolvedValueOnce(new Response(sse, { headers: { "Content-Type": "text/event-stream" } }));
  const text = await chat({ url: "https://model.test/v1", model: "test", key: "", mode: "text", temperature: 0, contextTokens: 4096, parallel: 1 }, "系统", "用户", new AbortController().signal);
  expect(text).toBe("OK");
  expect(String(request.mock.calls[0]?.[0])).toBe("https://model.test/v1/chat/completions");
  const reqBody = JSON.parse(request.mock.calls[0]?.[1]?.body as string);
  expect(reqBody.stream).toBe(true);
  expect(reqBody.messages[1].content).toContain("系统");
});

const batch = (start: number, end: number) => ({
  start,
  end,
  from: start,
  index: 0,
  total: 1,
  padPrev: false,
  padNext: false,
  pcm: new Float32Array(16000),
});

it("ASR 请求字词时间戳并映射回视频时间", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(
    JSON.stringify({ words: [{ start: 1, end: 2, word: " hello." }] }),
  ));
  const config = { url: "https://asr.test", model: "whisper-1", key: "", glossary: "" };
  const { cues } = await transcribe(batch(10, 12), config, new AbortController().signal);
  expect((request.mock.calls[0]?.[1]?.body as FormData).getAll("timestamp_granularities[]")).toEqual(["segment", "word"]);
  expect(cues).toEqual([{ start: 11, end: 12, text: "hello." }]);
  request.mockResolvedValueOnce(new Response(JSON.stringify({ words: [{ start: 0, end: 0.1, word: "字幕阅读速度过快。" }] })));
  const fast = await transcribe(batch(0, 1), config, new AbortController().signal);
  expect(fast.cues[0]?.review).toContain("阅读速度过快");
  expect(cleanAsrText("language English<asr_text>Hello")).toBe("Hello");
  request.mockResolvedValueOnce(new Response("unsupported", { status: 500 }));
  request.mockResolvedValueOnce(
    new Response(JSON.stringify({ segments: [{ start: 0, end: 1, text: " hello" }] })),
  );
  const fallback = await transcribe(batch(10, 12), config, new AbortController().signal);
  expect(fallback.cues[0]).toMatchObject({ start: 10, end: 11, review: expect.stringContaining("字词对齐") });
  expect((request.mock.calls[3]?.[1]?.body as FormData).getAll("timestamp_granularities")).toEqual(["segment", "word"]);
});
it("ASR 根据完整 Chat 地址选择音频协议", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: [{ type: "text", text: "hear" }, { type: "text", text: "d" }] } }] })));
  const { text } = await transcribe(batch(12, 18), { url: "https://asr.test/v1/chat/completions", model: "m", key: "", glossary: "" }, new AbortController().signal);
  expect(text).toBe("heard");
  expect(sentences(text, 12, 18)).toEqual([{ start: 12, end: 18, text: "heard" }]);
  expect(JSON.parse(request.mock.calls[0]?.[1]?.body as string).messages[0].content[0].type).toBe("input_audio");
});

it("原生 Ollama ASR 按 images 传 WAV 并按句子切分", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message: { content: "language Chinese<asr_text>第一句话说的内容比较长。第二句话说的内容也很长。" } })));
  const result = await transcribe(batch(0, 10), { url: "http://127.0.0.1:11434/api/chat", model: "qwen3-asr", key: "", glossary: "术语" }, new AbortController().signal);
  const body = JSON.parse(request.mock.calls[0]?.[1]?.body as string);
  expect(body.messages[0].role).toBe("system");
  expect(body.messages[0].content).toBe("术语");
  expect(body.messages[1].images[0]).toMatch(/^[A-Za-z0-9+/]+=*$/);
  expect(body.messages[1].audio).toBeUndefined();
  expect(result.language).toBe("Chinese");
  const cues = sentences(result.text, 0, 10);
  expect(cues.map((item) => item.text)).toEqual(["第一句话说的内容比较长。", "第二句话说的内容也很长。"]);
  expect(cues[0]?.start).toBe(0);
  expect(cues.at(-1)?.end).toBe(10);
});
it("ASR 解析语言标签并去掉重叠文字", () => {
  expect(asrText("language Chinese<asr_text>你好世界")).toEqual({ text: "你好世界", language: "Chinese" });
  expect(asrText("<asr_text>纯文本")).toEqual({ text: "纯文本", language: "" });
  expect(dedupeTranscriptOverlap("前面说的话今天天气不错", "今天天气不错，我们继续。")).toBe("我们继续。");
  expect(dedupeTranscriptOverlap("hello world", "world again")).toBe("again");
  expect(dedupeTranscriptOverlap("大家好，今天天气不错。", "今天天气不错，我们继续！")).toBe("我们继续！");
  expect(dedupeTranscriptOverlap("Hello, world.", "hello world! Next.")).toBe("Next.");
});

describe("字幕", () => {
  it("保留导入时间并可导出", () => {
    const cues = parseSubtitle(
      "1\n00:00:01,000 --> 00:00:02,500\n你好\n\n2\n00:00:03,000 --> 00:00:04,000\n世界",
    );
    expect(cues).toHaveLength(2);
    expect(cues[0]?.start).toBe(1);
    expect(exportSubtitle(cues, "vtt")).toContain(
      "00:00:01.000 --> 00:00:02.500",
    );
  });
  it("拒绝重叠和越界字幕", () => {
    const overlap = [
      { start: 0, end: 2, text: "甲" },
      { start: 1, end: 3, text: "乙" },
    ];
    expect(() => validateCues(overlap, 10)).toThrow();
    const marked = markSubtitleOverlaps(overlap);
    expect(marked[1]?.review).toContain("时间重叠");
    expect(marked[1]?.start).toBe(1);
    expect(() => validateCues(marked, 10)).toThrow();
    expect(() =>
      validateCues([{ start: 0, end: 11, text: "甲" }], 10),
    ).toThrow();
  });
  it("拒绝把未对齐文字静默丢弃后导出", () => {
    expect(() =>
      exportSubtitle([{ start: 0, end: 1, text: "甲" }, { text: "乙" }], "srt"),
    ).toThrow("未对齐");
    const pending = [{ start: 0, end: 1, text: "甲", review: "需校对" }];
    expect(() => exportSubtitle(pending, "srt")).toThrow("待校对");
  });
  it("课程页编辑保留原时间并标出新增或缺少时间的字幕", () => {
    const previous = [
      { start: 10.25, end: 11.5, text: "旧句\n续行" },
      { start: 20, end: 21, text: "下一句" },
    ];
    const text = formatInlineTranscript(previous)
      .replace("旧句", "新句")
      .replace("[00:20] 下一句", "[00:30] 新时间");
    const edited = parseInlineTranscript(text, previous);
    expect(edited).toEqual([
      { ...previous[0], text: "新句\n续行" },
      {
        start: 30,
        text: "新时间",
        review: "时间需要在字幕校对中确认",
      },
    ]);
    expect(parseInlineTranscript("甲\n乙", []).map((item) => item.text)).toEqual([
      "甲",
      "乙",
    ]);
  });
});

it("笔记修订冲突不会覆盖正文", async () => {
  const saved = await saveNote(makeNote("n", "甲", 0), 0);
  await expect(saveNote({ ...saved, markdown: "乙" }, 0)).rejects.toThrow(
    "更新",
  );
  expect((await db.notes.get("n"))?.markdown).toBe("甲");
});

it("已取消的生成任务不能发布迟到结果", async () => {
  const note = await saveNote(makeNote("n", "用户草稿", 0), 0);
  await db.jobs.put({
    id: "job",
    kind: "note",
    noteId: note.id,
    state: "cancelled",
    stage: "已取消",
    completed: 0,
    total: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  await expect(saveNote({ ...note, markdown: "迟到结果" }, 1, "job"))
    .rejects.toThrow("任务已取消");
  expect((await db.notes.get(note.id))?.markdown).toBe("用户草稿");
});

it("同步冲突保留本地记录并标出远端冲突", async () => {
  const base = await capture();
  const note = makeNote("n", "原文");
  const local = { ...base, notes: [{ ...note, markdown: "本机" }] };
  const remote = { ...base, notes: [{ ...note, markdown: "远端" }] };
  const result = merge(local, remote, { ...base, notes: [note] });
  expect(result.snapshot.notes[0]?.markdown).toBe("本机");
  expect(result.conflicts).toContain("notes:n");
});

it("同步替换会应用删除，普通导入保留本机额外记录", async () => {
  const note = makeNote("n");
  const empty = await capture();
  await db.notes.put(note);
  await importSnapshot(empty);
  expect(await db.notes.get("n")).toBeDefined();
  await importSnapshot(empty, true);
  expect(await db.notes.get("n")).toBeUndefined();
});

it("完整备份排除媒体缓存且恢复时保留缓存与图片", async () => {
  const image = { id: "image", blob: new Blob(["image"]), mime: "image/png", digest: "image" };
  const media = { id: "media:e:audio", episodeId: "e", mediaType: "audio" as const, blob: new Blob(["audio"]), mime: "audio/mp4", digest: "audio" };
  await db.assets.bulkPut([image, media]);
  const backup = await capture();
  expect(backup.assets.map((item) => item.id)).toEqual(["image"]);
  await importSnapshot(backup, true);
  expect(await db.assets.get(image.id)).toBeDefined();
  expect(await db.assets.get(media.id)).toBeDefined();
});

it("WebDAV 同步应用远端删除并使用条件上传", async () => {
  const note = makeNote("n");
  await db.notes.put(note);
  const base = await capture();
  await db.sync.put({
    id: "webdav",
    baseline: JSON.stringify(base),
    updatedAt: 1,
  });
  const remote = { ...base, notes: [] };
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_url, options) =>
      options?.method === "PUT"
        ? new Response(null, { status: 204, headers: { ETag: '"v2"' } })
        : new Response(JSON.stringify(remote), {
            status: 200,
            headers: { ETag: '"v1"' },
          }),
    );
  await syncWebdav({
    url: "https://example.com/notes.json",
    username: "u",
    password: "p",
    auto: false,
  });
  expect(await db.notes.get("n")).toBeUndefined();
  expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
    "If-Match": '"v1"',
  });
});

it("服务器忽略 If-Match 时提示缺少并发保护", async () => {
  const base = await capture();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) =>
    options?.method === "PUT"
      ? new Response(null, { status: 201 })
      : new Response(JSON.stringify(base), { status: 200, headers: { ETag: '"v1"' } }),
  );
  expect(await syncWebdav({ url: "https://h/f.json", username: "u", password: "p", auto: false })).toContain("并发保护");
});

it("JSON 恢复后的闪卡可以继续复习", async () => {
  const scheduler = await DefaultScheduler();
  const state = JSON.parse(
    JSON.stringify(scheduler.newCard({ now: new Date() })),
  );
  await db.cards.put({
    id: "c",
    episodeId: "e",
    front: "问题",
    back: "答案",
    dueAt: Date.now(),
    state,
  });
  await reviewCard("c", 3);
  expect((await db.cards.get("c"))?.dueAt).toBeGreaterThan(Date.now());
});

it("仅修改学习标记不新增历史版本", async () => {
  const saved = await saveNote(makeNote("n", "正文", 0), 0);
  const marked = await saveNote({ ...saved, mark: "star" }, 1);
  expect(marked.revision).toBe(2);
  expect(await db.revisions.where("noteId").equals("n").count()).toBe(0);
});

it("WebDAV 记住不支持条件写且不生成自动恢复点", async () => {
  const base = await capture();
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, o) =>
    new Response(o?.method === "PUT" ? null : JSON.stringify(base), { status: o?.method === "PUT" ? 204 : 200, headers: { ETag: '"v1"' } }),
  );
  const cfg = { url: "https://koofr.test/f.json", username: "u", password: "p", auto: false };
  await syncWebdav(cfg);
  const first = fetchMock.mock.calls.filter(([, o]) => o?.method === "PUT").length;
  fetchMock.mockClear();
  await syncWebdav(cfg);
  expect([first, fetchMock.mock.calls.filter(([, o]) => o?.method === "PUT").length]).toEqual([2, 1]);
  expect((await db.sync.get("webdav"))?.conditional).toBe(false);
  expect(await db.sync.where("id").startsWith("restore:").count()).toBe(0);
});

it("学习题目兼容围栏 JSON 并软删除旧闪卡", async () => {
  const cfg = { url: "https://m.test/v1", model: "m", key: "k", mode: "text" as const, temperature: 0.3, parallel: 1, contextTokens: 16000 };
  const tr = { id: "t", episodeId: "e", source: "platform" as const, segments: [{ start: 12, end: 20, text: "课程内容" }], revision: 1, createdAt: 0, updatedAt: 0 };
  const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  const quizJson = JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ prompt: `问题${i}`, options: ["A", "B", "C", "D"], answer: 0, explanation: "对", start: 12 })));
  const cardJson = (tag: string) => JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ front: `${tag}${i}`, back: "答" })));
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(reply(`提示 [00:12]：\n\`\`\`json\n${quizJson}\n\`\`\``))
    .mockResolvedValueOnce(reply(cardJson("旧")))
    .mockResolvedValueOnce(reply(cardJson("新")));
  expect((await generateQuiz("e", tr, cfg, new AbortController().signal)).questions).toHaveLength(5);
  await generateCards("e", tr, cfg, new AbortController().signal);
  await generateCards("e", tr, cfg, new AbortController().signal);
  const cards = await db.cards.where("episodeId").equals("e").toArray();
  expect([cards.filter((c) => !c.deleted).length, cards.filter((c) => c.deleted).length]).toEqual([6, 6]);
});

it("支持解析 Bilibili list 链接中的 BVID 与分集", async () => {
  const view = { code: 0, message: "0", data: { bvid: "BV1xx411c7mD", title: "总课", duration: 90, pages: [{ cid: 1, page: 1, part: "P1", duration: 30 }, { cid: 2, page: 2, part: "P2", duration: 60 }] } };
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }));
  expect(await getEpisode("https://www.bilibili.com/list/watchlater?bvid=BV1xx411c7mD&p=2")).toMatchObject({ id: "BV1xx411c7mD:2", page: 2, title: "P2" });
});

it("普通备份导入按更新时间保留较新记录", async () => {
  const base = await capture();
  await db.notes.put({ ...makeNote("n1", "本地新版"), updatedAt: 200 });
  await db.notes.put({ ...makeNote("n2", "本地旧版"), updatedAt: 100 });
  await importSnapshot({
    ...base,
    notes: [
      { ...makeNote("n1", "备份旧版"), updatedAt: 50 },
      { ...makeNote("n2", "备份新版"), updatedAt: 300 },
    ],
  });
  expect((await db.notes.get("n1"))?.markdown).toBe("本地新版");
  expect((await db.notes.get("n2"))?.markdown).toBe("备份新版");
});

it("闪卡追加模式保留既有卡片，多轮对话保留历史消息，工作区保留最新上限", async () => {
  const cfg = { url: "https://m.test/v1", model: "m", key: "k", mode: "text" as const, temperature: 0.3, parallel: 1, contextTokens: 16000 };
  const tr = { id: "t", episodeId: "e", source: "platform" as const, segments: [{ start: 1, end: 5, text: "内容" }], revision: 1, createdAt: 0, updatedAt: 0 };
  const cardJson = (tag: string) => JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ front: `${tag}${i}`, back: "答" })));
  const fetchMock = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: cardJson("甲") } }] }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: cardJson("乙") } }] }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "追问回答" } }] }), { status: 200 }));
  await generateCards("e", tr, cfg, new AbortController().signal, false);
  await generateCards("e", tr, cfg, new AbortController().signal, true);
  expect((await db.cards.where("episodeId").equals("e").toArray()).filter((c) => !c.deleted)).toHaveLength(12);
  await chat(cfg, "系统", [{ role: "user", content: "问1" }, { role: "assistant", content: "答1" }, { role: "user", content: "问2" }], new AbortController().signal);
  expect(JSON.parse(fetchMock.mock.calls[2]?.[1]?.body as string).messages).toHaveLength(4);
  await db.workspaces.bulkPut([{ id: "w1", episodeId: "e", createdAt: 1 }, { id: "w2", episodeId: "e", createdAt: 2 }, { id: "w3", episodeId: "e", createdAt: 3 }]);
  await pruneWorkspaces(2);
  expect((await db.workspaces.toArray()).map((w) => w.id).sort()).toEqual(["w2", "w3"]);
});

it("打开新库时自动迁移并清理旧 bbbnote 数据库", async () => {
  const legacy = new Dexie("bbbnote");
  legacy.version(1).stores({ notes: "id,episodeId,kind,updatedAt,deleted" });
  await legacy.open();
  await legacy.table("notes").put(makeNote("legacy-1", "旧库笔记"));
  legacy.close();
  db.close();
  await db.delete();
  await db.open();
  expect((await db.notes.get("legacy-1"))?.markdown).toBe("旧库笔记");
  expect(await Dexie.exists("bbbnote")).toBe(false);
});
