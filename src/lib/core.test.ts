import "fake-indexeddb/auto";
import Dexie from "dexie";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultScheduler } from "ts-fsrs";
import { db, clearAllLocalDb, createJob, deleteEpisodeData, pruneWorkspaces, saveNote } from "./db";
import { addImage } from "./assets";
import { capture, importSnapshot, validateSnapshot } from "./backup";
import { defaultSettings, mergeImportedSettings, normalizeSettings } from "./settings";
import {
  exportSubtitle,
  formatInlineTranscript,
  markSubtitleOverlaps,
  parseClock,
  parseInlineTranscript,
  parseSubtitle,
  validateCues,
} from "./subtitles";
import { merge, syncWebdav } from "./sync";
import {
  createCard,
  cardsTsv,
  generateCards,
  generateQuiz,
  isMasteredBy,
  noteContext,
  resetCard,
  previewIntervals,
  recallFeedback,
  reviewCard,
  scheduleNext,
  submitQuizAnswers,
} from "./learn";
import { asrText, cleanAsrText, clipCues, dedupeTranscriptOverlap, sentences } from "./asr";
import { cleanTabTitle, getEpisode } from "./bilibili";
import type { AsrConfig, Episode, Job, Mode, Note, Transcript } from "./types";
import {
  cleanPreviewBody,
  enforceNoteLimits,
  markUnverifiedTokens,
  parseAnnotations,
  preprocessMarkdown,
  serializeAnnotations,
  transcriptChunks,
} from "./markdown";
import { chat, modeAllowed, probeMedia, transcribe } from "./llm";
import { layoutMarginCards, locateAnchor, openAnnoCount, readNoteAnnos } from "./annotations";
import { missingEpisodes } from "./batch";

const makeNote = (id: string, markdown = "正文", revision = 1, ep = "e"): Note => ({
  id,
  episodeId: ep,
  kind: "detailed",
  title: "笔记",
  markdown,
  state: "done",
  revision,
  updatedAt: 0,
});
const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers });
const chatRes = (content: string) => jsonRes({ choices: [{ message: { content } }] });
const makeTr = (segments: Transcript["segments"], episodeId = "e"): Transcript => ({
  id: "t",
  episodeId,
  source: "platform",
  segments,
  revision: 1,
  createdAt: 0,
  updatedAt: 0,
});
const cfg = (contextTokens = 16000) => ({
  url: "https://m.test/v1",
  provider: "openai" as const,
  model: "m",
  key: "k",
  mode: "text" as const,
  temperature: 0.3,
  parallel: 1,
  contextTokens,
});
const ollama = (contextTokens = 16000) => ({
  ...cfg(contextTokens),
  url: "http://127.0.0.1:11434/api/chat",
  provider: "ollama" as const,
  key: "",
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
const asrCfg = (patch: Partial<AsrConfig> = {}): AsrConfig => ({
  url: "https://asr.test",
  provider: "whisper",
  model: "m",
  key: "",
  glossary: "",
  ...patch,
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await db.delete();
  await db.open();
});

it("学习资料分段保留文字稿首尾内容", () => {
  expect(
    transcriptChunks(makeTr(["首", "中", "尾"].map((text) => ({ text }))), 1)
      .join("")
      .replaceAll("\n", ""),
  ).toContain("首中尾");
});

it("批量生成跳过同类型已完成笔记和活动任务，但不跳过其他形式", () => {
  const course: Episode = {
    id: "BV1:11",
    bvid: "BV1",
    cid: 11,
    page: 1,
    title: "课程",
    courseTitle: "课程",
    duration: 60,
    pages: [
      { cid: 11, page: 1, title: "第一节", duration: 60 },
      { cid: 22, page: 2, title: "第二节", duration: 70 },
      { cid: 33, page: 3, title: "第三节", duration: 80 },
    ],
    url: "https://www.bilibili.com/video/BV1/?p=1",
  };
  const active: Job = {
    id: "j",
    kind: "note",
    episodeId: "BV1:22",
    noteId: "n-active",
    state: "queued",
    stage: "排队中",
    completed: 0,
    total: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  const notes = [
    makeNote("n", "正文", 1, "BV1:11"),
    { ...makeNote("n-active", "", 1, "BV1:22"), state: "queued" as const },
  ];
  expect(
    missingEpisodes(course, notes, [active], "detailed").map(({ id, title, duration, url }) => ({
      id,
      title,
      duration,
      url,
    })),
  ).toEqual([
    { id: "BV1:33", title: "第三节", duration: 80, url: "https://www.bilibili.com/video/BV1/?p=3" },
  ]);
  expect(missingEpisodes(course, notes, [active], "summary").map((i) => i.id)).toEqual([
    "BV1:11",
    "BV1:22",
    "BV1:33",
  ]);
  expect(
    missingEpisodes(
      course,
      [{ ...makeNote("n2", "", 1, "BV1:11"), state: "partial" }],
      [active],
    ).map((i) => i.id),
  ).toEqual(["BV1:11", "BV1:33"]);
});

it("生成模型补全 chat 路径、增量流式回调并避免重复 system 拼接", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"","reasoning_content":"想"},"index":0}]}\n\ndata: {"choices":[{"delta":{"content":"O"},"index":0}]}\n\ndata: {"choices":[{"delta":{"content":"K"},"finish_reason":"stop","index":0}]}\n\ndata: [DONE]\n\n';
  const req = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(chatRes(""))
    .mockResolvedValueOnce(new Response(sse, { headers: { "Content-Type": "text/event-stream" } }));
  const tokens: string[] = [];
  expect(
    await chat(
      { ...cfg(4096), url: "https://model.test/v1", model: "test", key: "", temperature: 0 },
      "系统",
      "用户",
      new AbortController().signal,
      (t) => tokens.push(t),
    ),
  ).toBe("OK");
  expect(tokens.at(-1)).toBe("OK");
  expect(String(req.mock.calls[0]?.[0])).toBe("https://model.test/v1/chat/completions");
  expect(JSON.parse(req.mock.calls[0]?.[1]?.body as string)).toMatchObject({
    stream: true,
    messages: [
      { role: "system", content: "系统" },
      { role: "user", content: "用户" },
    ],
  });
});

it("生成模型在 think 标签跨 chunk 拆分时仍只输出正文", async () => {
  const parts = [
    'data: {"choices":[{"delta":{"content":"A<th"},"index":0}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ink>想</think>"},"index":0}]}\n\n',
    'data: {"choices":[{"delta":{"content":"B"},"index":0}]}\n\n',
    'data: {"choices":[{"delta":{"content":"C"},"index":0}]}\n\n',
    "data: [DONE]\n\n",
  ];
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      new ReadableStream({
        start(c) {
          for (const p of parts) c.enqueue(new TextEncoder().encode(p));
          c.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    ),
  );
  const tokens: string[] = [];
  expect(
    await chat(cfg(4096), "", "用户", new AbortController().signal, (t) => tokens.push(t)),
  ).toBe("ABC");
  expect(tokens.at(-1)).toBe("ABC");
});

it("Ollama 原生 chat 传递 num_ctx 并解析换行分隔的流", async () => {
  const stream = new Response(
    '{"message":{"content":"答"},"done":false}\n{"message":{"content":"案"},"done":false}\n{"done":true,"done_reason":"stop"}\n',
    { headers: { "Content-Type": "application/x-ndjson" } },
  );
  const req = vi.spyOn(globalThis, "fetch").mockResolvedValue(stream);
  expect(await chat(ollama(8192), "系统", "用户", new AbortController().signal)).toBe("答案");
  expect(String(req.mock.calls[0]?.[0])).toBe("http://127.0.0.1:11434/api/chat");
  expect(JSON.parse(req.mock.calls[0]?.[1]?.body as string)).toMatchObject({
    model: "m",
    stream: true,
    think: false,
    options: { temperature: 0.3, num_ctx: 8192 },
    messages: [
      { role: "system", content: "系统" },
      { role: "user", content: "用户" },
    ],
  });
});

it("Ollama 原生 chat 从同时带 done 与正文的单包中取回文本", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response('{"message":{"content":"单包正文"},"done":true,"done_reason":"length"}\n'),
  );
  expect(await chat(ollama(), "", "用户", new AbortController().signal)).toBe("单包正文");
});

it("Ollama 原生 chat 流式输出同样过滤思考标签", async () => {
  const tokens: string[] = [];
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      '{"message":{"content":"<think>推理"},"done":false}\n{"message":{"content":"中</think>正文"},"done":false}\n{"done":true}\n',
    ),
  );
  expect(
    await chat(ollama(), "", "用户", new AbortController().signal, (t) => tokens.push(t)),
  ).toBe("正文");
  expect(tokens).toEqual(["正文"]);
});

it("聊天协议由设置决定，同地址不再被路径推断覆盖", async () => {
  const stream = new Response('{"message":{"content":"原生"},"done":false}\n{"done":true}\n', {
    headers: { "Content-Type": "application/x-ndjson" },
  });
  const req = vi.spyOn(globalThis, "fetch").mockResolvedValue(stream);
  expect(
    await chat(
      { ...ollama(), url: "https://m.test/v1/chat/completions" },
      "",
      "用户",
      new AbortController().signal,
    ),
  ).toBe("原生");
  expect(String(req.mock.calls[0]?.[0])).toBe("https://m.test/v1/chat/completions");
  expect(JSON.parse(req.mock.calls[0]?.[1]?.body as string)).toMatchObject({
    stream: true,
    think: false,
  });
});

it("超时与中止给出中文提示而不是裸 DOMException", async () => {
  const timeout = new Error("signal timed out");
  timeout.name = "TimeoutError";
  vi.spyOn(globalThis, "fetch").mockRejectedValue(timeout);
  await expect(chat(cfg(), "", "用户", AbortSignal.timeout(15000))).rejects.toThrow(
    "模型服务响应超时",
  );

  const aborted = new Error("aborted");
  aborted.name = "AbortError";
  vi.spyOn(globalThis, "fetch").mockRejectedValue(aborted);
  await expect(chat(cfg(), "", "用户", new AbortController().signal)).rejects.toThrow(
    "模型服务中断了连接",
  );
  const stop = new AbortController();
  stop.abort();
  await expect(chat(cfg(), "", "用户", stop.signal)).rejects.toThrow("请求已取消");

  vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  // prettier-ignore
  await expect(chat(cfg(), "", "用户", new AbortController().signal)).rejects.toThrow("无法连接模型服务");
});

it("不支持图片的模型在报错时给出能力提示", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({ error: { message: "unknown variant `image_url`, expected `text`" } }),
      { status: 400 },
    ),
  );
  await expect(
    chat(
      cfg(4096),
      "",
      [
        { type: "text", text: "看图" },
        { type: "image", url: "data:image/png;base64,AA" },
      ],
      new AbortController().signal,
    ),
  ).rejects.toThrow("不接受图片或视频输入");
});

it("Ollama 原生接口在收到视频片段时提前拒绝", async () => {
  const req = vi.spyOn(globalThis, "fetch");
  await expect(
    chat(
      ollama(4096),
      "",
      [
        { type: "text", text: "看视频" },
        { type: "video", url: "data:video/mp4;base64,AA", fps: 1 },
      ],
      new AbortController().signal,
    ),
  ).rejects.toThrow("不接受图片或视频输入");
  expect(req).not.toHaveBeenCalled();
});

it("ASR 服务拒绝音频时给出模型能力提示", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ error: "this model does not support images" }), { status: 400 }),
  );
  await expect(
    transcribe(
      batch(0, 2),
      asrCfg({ url: "http://127.0.0.1:11434/api/chat", provider: "ollama", model: "qwen3:8b" }),
      new AbortController().signal,
    ),
  ).rejects.toThrow("请确认当前地址对应的模型支持音频");
});

it("ASR 请求字词时间戳并映射回视频时间", async () => {
  const config = asrCfg({ model: "whisper-1" });
  const req = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(jsonRes({ words: [{ start: 1, end: 2, word: " hello." }] }))
    .mockResolvedValueOnce(jsonRes({ words: [{ start: 0, end: 0.1, word: "字幕阅读速度过快。" }] }))
    .mockResolvedValueOnce(new Response("unsupported", { status: 500 }))
    .mockResolvedValueOnce(jsonRes({ segments: [{ start: 0, end: 1, text: " hello" }] }));
  expect((await transcribe(batch(10, 12), config, new AbortController().signal)).cues).toEqual([
    { start: 11, end: 12, text: "hello." },
  ]);
  expect(requestForm(req, 0).getAll("timestamp_granularities[]")).toEqual(["segment", "word"]);
  expect(
    (await transcribe(batch(0, 1), config, new AbortController().signal)).cues[0]?.review,
  ).toContain("阅读速度过快");
  expect(cleanAsrText("language English<asr_text>Hello")).toBe("Hello");
  expect(
    (await transcribe(batch(10, 12), config, new AbortController().signal)).cues[0],
  ).toMatchObject({ start: 10, end: 11, review: expect.stringContaining("字词对齐") });
  expect(requestForm(req, 3).getAll("timestamp_granularities")).toEqual(["segment", "word"]);
});
const requestForm = (req: ReturnType<typeof vi.spyOn>, idx: number) =>
  req.mock.calls[idx]?.[1]?.body as FormData;

it("ASR 分段结果只平移一次并夹在分段区间内", () => {
  expect(clipCues([{ start: 20.5, end: 21.4, text: "句" }], { start: 19.5, end: 39 })[0]).toEqual({
    start: 20.5,
    end: 21.4,
    text: "句",
  });
  expect(
    clipCues([{ start: 3, end: 99, text: "越界" }], { start: 19.5, end: 39 })[0],
  ).toMatchObject({
    start: 19.5,
    end: 39,
  });
  expect(clipCues([{ text: "缺时间" }], { start: 19.5, end: 39 })[0]).toMatchObject({
    start: 19.5,
    end: 39,
  });
});

it("中文报错也能识别为模型能力不足", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ error: { message: "当前模型不支持图片输入" } }), { status: 400 }),
  );
  await expect(
    chat(
      cfg(4096),
      "",
      [
        { type: "text", text: "看图" },
        { type: "image", url: "data:image/png;base64,AA" },
      ],
      new AbortController().signal,
    ),
  ).rejects.toThrow("不接受图片或视频输入");
});

it("网关屏蔽上游原因时仍提示图片可能是模型能力问题", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        error: {
          message:
            '[400]: {"error":{"type":"server_error","message":"Upstream request failed: [400] Provider returned error"}}',
        },
      }),
      { status: 400 },
    ),
  );
  const run = () =>
    chat(
      cfg(4096),
      "",
      [
        { type: "text", text: "看图" },
        { type: "image", url: "data:image/png;base64,AA" },
      ],
      new AbortController().signal,
    );
  await expect(run()).rejects.toThrow("模型不支持该输入时也是这个错误");
  await expect(chat(cfg(4096), "", "纯文字", new AbortController().signal)).rejects.not.toThrow(
    "模型不支持该输入时也是这个错误",
  );
});

it("媒体探测逐项实测四档能力", async () => {
  const spy = vi.spyOn(globalThis, "fetch");
  const probe = (answers: (string | Response)[], c: Parameters<typeof probeMedia>[0] = cfg()) => {
    spy.mockReset();
    for (const a of answers) spy.mockResolvedValueOnce(typeof a === "string" ? chatRes(a) : a);
    return probeMedia(c);
  };
  expect(await probe(["OK", "红色", "42", "melon"])).toContain("建议能力设为「音视频全模态」");
  // 网关收下视频字段却丢内容时，与“答非所问”区分开，两者都算不可用
  const dropped = await probe(["OK", "红色", "我没有收到任何视频", "无法识别"]);
  expect(dropped).toContain("视频画面：不可用（模型读不到内容）");
  expect(dropped).toContain("音视频全模态：不可用（模型答非所问）");
  expect(dropped).toContain("建议能力设为「图文多模态」");
  // 协议不支持的能力直接标注；图片被服务拒绝时终止并保留已确认结果
  expect(await probe(["OK", "OK"], ollama())).toContain("视频画面：不可用（协议不支持）");
  const denied = new Response('{"error":{"message":"does not support image"}}', { status: 400 });
  expect(await probe(["OK", denied])).toBe(
    "仅文本：可用 · 图文多模态：不可用。建议能力设为「仅文本」。",
  );
  vi.restoreAllMocks();
});

it("档位只按协议能力判定", () => {
  const textOnly = { image: false, video: false };
  const imageOnly = { image: true, video: false };
  expect(
    (["text", "image", "video", "omni"] as Mode[]).map((m) => modeAllowed(m, textOnly)),
  ).toEqual([true, false, false, false]);
  expect(
    (["text", "image", "video", "omni"] as Mode[]).map((m) => modeAllowed(m, imageOnly)),
  ).toEqual([true, true, false, false]);
});

it("ASR 根据完整 Chat 地址选择音频协议", async () => {
  const req = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonRes({
      choices: [
        {
          message: {
            content: [
              { type: "text", text: "hear" },
              { type: "text", text: "d" },
            ],
          },
        },
      ],
    }),
  );
  const { text } = await transcribe(
    batch(12, 18),
    asrCfg({ url: "https://asr.test/v1/chat/completions", provider: "openai" }),
    new AbortController().signal,
  );
  expect(text).toBe("heard");
  expect(sentences(text, 12, 18)).toEqual([{ start: 12, end: 18, text: "heard" }]);
  expect(JSON.parse(req.mock.calls[0]?.[1]?.body as string).messages[0].content[0].type).toBe(
    "input_audio",
  );
});

it("转写协议由设置决定，不随地址变化", async () => {
  const body = { text: "from whisper", choices: [{ message: { content: "from chat" } }] };
  const req = vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes(body));
  const same = "https://asr.test/v1/chat/completions";
  expect(
    (await transcribe(batch(0, 2), asrCfg({ url: same }), new AbortController().signal)).text,
  ).toBe("from whisper");
  expect(req.mock.calls[0]?.[1]?.body).toBeInstanceOf(FormData);
  expect(
    (
      await transcribe(
        batch(0, 2),
        asrCfg({ url: same, provider: "openai" }),
        new AbortController().signal,
      )
    ).text,
  ).toBe("from chat");
  expect(typeof req.mock.calls[1]?.[1]?.body).toBe("string");
});

it("原生 Ollama ASR 按 images 传 WAV 并按句子切分", async () => {
  const req = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonRes({
      message: {
        content: "language Chinese<asr_text>第一句话说的内容比较长。第二句话说的内容也很长。",
      },
    }),
  );
  const result = await transcribe(
    batch(0, 10),
    asrCfg({
      url: "http://127.0.0.1:11434/api/chat",
      provider: "ollama",
      model: "qwen3-asr",
      glossary: "术语",
    }),
    new AbortController().signal,
  );
  const body = JSON.parse(req.mock.calls[0]?.[1]?.body as string);
  expect(body.messages[0]).toEqual({ role: "system", content: "术语" });
  expect(body.messages[1].images[0]).toMatch(/^[A-Za-z0-9+/]+=*$/);
  expect(body.messages[1].audio).toBeUndefined();
  expect(result.language).toBe("Chinese");
  const cues = sentences(result.text, 0, 10);
  expect(cues.map((i) => i.text)).toEqual(["第一句话说的内容比较长。", "第二句话说的内容也很长。"]);
  expect([cues[0]?.start, cues.at(-1)?.end]).toEqual([0, 10]);
});

it("ASR 解析语言标签并去掉重叠文字", () => {
  expect(asrText("language Chinese<asr_text>你好世界")).toEqual({
    text: "你好世界",
    language: "Chinese",
  });
  expect(asrText("<asr_text>纯文本")).toEqual({ text: "纯文本", language: "" });
  for (const [prev, next, expected] of [
    ["前面说的话今天天气不错", "今天天气不错，我们继续。", "我们继续。"],
    ["hello world", "world again", "again"],
    ["大家好，今天天气不错。", "今天天气不错，我们继续！", "我们继续！"],
    ["Hello, world.", "hello world! Next.", "Next."],
  ])
    expect(dedupeTranscriptOverlap(prev!, next!)).toBe(expected);
});

describe("笔记质量规则", () => {
  it("超限截断并显式标注；限内与 custom 不动", () => {
    const sections = Array.from({ length: 10 }, (_, i) => `## 节${i}\n\n正文`).join("\n\n");
    const r = enforceNoteLimits(sections, "detailed");
    expect([r.truncated, (r.markdown.match(/^## /gm) || []).length]).toEqual([true, 8]);
    expect(r.markdown).toContain("已截断");
    expect(enforceNoteLimits("## 一\n\n短", "detailed").truncated).toBe(false);
    expect(enforceNoteLimits(sections, "custom").truncated).toBe(false);
    const long = `## 一\n\n${"字".repeat(9000)}`;
    expect(enforceNoteLimits(long, "detailed").markdown.length).toBeLessThan(7700);
  });
  it("代码 token 不在文字稿中标黄，在则不动", () => {
    const md = "```c\n#define SRAM_BASE 0x30000000\nint bootloader_init(void);\n```";
    const out = markUnverifiedTokens(md, "启动地址是 0x30000000");
    expect(out).not.toContain('<mark class="tok-unverified">0x30000000</mark>');
    expect(out).toContain('<mark class="tok-unverified">bootloader_init</mark>');
    expect(markUnverifiedTokens(md, "")).toBe(md);
  });
});

describe("字幕", () => {
  it("保留导入时间并可导出，拒绝重叠越界与未对齐", () => {
    const cues = parseSubtitle(
      "1\n00:00:01,000 --> 00:00:02,500\n你好\n\n2\n00:00:03,000 --> 00:00:04,000\n世界",
    );
    expect([cues.length, cues[0]?.start]).toEqual([2, 1]);
    expect(exportSubtitle(cues, "vtt")).toContain("00:00:01.000 --> 00:00:02.500");
    const overlap = [
      { start: 0, end: 2, text: "甲" },
      { start: 1, end: 3, text: "乙" },
    ];
    expect(() => validateCues(overlap, 10)).toThrow("第 2 条");
    const marked = markSubtitleOverlaps(overlap);
    expect(marked[1]?.review).toContain("时间重叠");
    expect(() => validateCues(marked, 10)).toThrow("第 2 条");
    expect(() => validateCues([{ start: 0, end: 11, text: "甲" }], 10)).toThrow("第 1 条");
    expect(() => exportSubtitle([{ start: 0, end: 1, text: "甲" }, { text: "乙" }], "srt")).toThrow(
      "未对齐",
    );
    expect(() =>
      exportSubtitle([{ start: 0, end: 1, text: "甲", review: "需校对" }], "srt"),
    ).toThrow("待校对");
  });
  it("课程页编辑保留原时间并标出新增或缺少时间的字幕", () => {
    const previous = [
      { start: 10.25, end: 11.5, text: "旧句\n续行" },
      { start: 20, end: 21, text: "下一句" },
    ];
    const edited = parseInlineTranscript(
      formatInlineTranscript(previous)
        .replace("旧句", "新句")
        .replace("[00:20] 下一句", "[00:30] 新时间"),
      previous,
    );
    expect(edited).toEqual([
      { ...previous[0], text: "新句\n续行" },
      { start: 30, text: "新时间", review: "时间需要在字幕校对中确认" },
    ]);
    expect(parseInlineTranscript("甲\n乙", []).map((i) => i.text)).toEqual(["甲", "乙"]);
    expect([parseClock("12:30"), parseClock("01:05:30"), parseClock("")]).toEqual([
      750,
      3930,
      undefined,
    ]);
  });
});

it("笔记修订并发冲突与取消任务防护", async () => {
  const saved = await saveNote(makeNote("n", "甲", 0), 0);
  await expect(saveNote({ ...saved, markdown: "乙" }, 0)).rejects.toThrow("更新");
  expect((await db.notes.get("n"))?.markdown).toBe("甲");
  await db.jobs.put({
    id: "job",
    kind: "note",
    noteId: saved.id,
    state: "cancelled",
    stage: "已取消",
    completed: 0,
    total: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  await expect(saveNote({ ...saved, markdown: "迟到结果" }, 1, "job")).rejects.toThrow(
    "任务已取消",
  );
  const marked = await saveNote({ ...saved, mark: "star" }, 1);
  expect([marked.revision, await db.revisions.where("noteId").equals("n").count()]).toEqual([2, 0]);
  // 后台任务用 jobs.update 而不是 put，已删除的任务行不会被写回。
  await db.jobs.delete("job");
  expect(await db.jobs.update("job", { stage: "写回" })).toBe(0);
  expect(await db.jobs.get("job")).toBeUndefined();
});

it("同步冲突、完整备份（含 chats 与旧版兼容）、WebDAV 与清理旧库", async () => {
  const note = makeNote("n", "原文");
  const base = await capture();
  const res = merge(
    { ...base, notes: [{ ...note, markdown: "本机" }] },
    { ...base, notes: [{ ...note, markdown: "远端" }] },
    { ...base, notes: [note] },
  );
  expect(res.snapshot.notes[0]?.markdown).toBe("本机");
  expect(res.conflicts).toContain("notes:n");

  const cfg = structuredClone(defaultSettings);
  const themed = await capture({ settings: cfg, theme: "dark" });
  const remoteWithCfg = JSON.parse(JSON.stringify(themed)) as typeof themed;
  expect(Object.keys(merge(themed, remoteWithCfg).snapshot)).not.toContain("settings");
  expect(Object.keys(merge(themed, remoteWithCfg).snapshot)).not.toContain("theme");
  const gone = merge(
    { ...base, notes: [] },
    { ...base, notes: [note] },
    { ...base, notes: [note] },
  );
  expect(gone.snapshot.notes).toEqual([]);

  const img = { id: "image", blob: new Blob(["image"]), mime: "image/png", digest: "image" };
  const media = {
    id: "media:e:audio",
    episodeId: "e",
    mediaType: "audio" as const,
    blob: new Blob(["audio"]),
    mime: "audio/mp4",
    digest: "audio",
  };
  await db.assets.bulkPut([img, media]);
  await db.chats.put({
    id: "e:ask",
    episodeId: "e",
    task: "ask",
    messages: [{ role: "user", text: "你好" }],
    updatedAt: 5,
  });
  const backup = await capture();
  expect([backup.assets.map((i) => i.id), backup.chats.length]).toEqual([["image"], 1]);
  await importSnapshot(backup, true);
  expect([
    !!(await db.assets.get("image")),
    !!(await db.assets.get("media:e:audio")),
    !!(await db.chats.get("e:ask")),
  ]).toEqual([true, true, true]);
  const legacySnap = { ...backup } as Record<string, unknown>;
  delete legacySnap.chats;
  await importSnapshot(legacySnap as unknown as Awaited<ReturnType<typeof capture>>, true, false);
  expect(await db.chats.count()).toBe(0);

  await db.notes.put(note);
  await importSnapshot(backup);
  expect(await db.notes.get("n")).toBeDefined();
  await importSnapshot(backup, true);
  expect(await db.notes.get("n")).toBeUndefined();

  await db.notes.put(note);
  const wBase = await capture();
  await db.sync.put({ id: "webdav", baseline: JSON.stringify(wBase), updatedAt: 1 });
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_u, o) =>
      o?.method === "PUT"
        ? new Response(null, { status: 204, headers: { ETag: '"v2"' } })
        : jsonRes({ ...wBase, notes: [] }, 200, { ETag: '"v1"' }),
    );
  await syncWebdav({
    url: "https://example.com/notes.json",
    username: "u",
    password: "p",
    auto: false,
  });
  expect(await db.notes.get("n")).toBeUndefined();
  expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ "If-Match": '"v1"' });

  fetchMock.mockImplementation(async (_u, o) =>
    o?.method === "PUT"
      ? new Response(null, { status: 201 })
      : jsonRes(wBase, 200, { ETag: '"v1"' }),
  );
  expect(
    await syncWebdav({ url: "https://h/f.json", username: "u", password: "p", auto: false }),
  ).toContain("并发保护");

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

it("普通备份导入按更新时间保留较新记录，并恢复历史卡片状态与工作区上限", async () => {
  const base = await capture();
  await db.notes.bulkPut([
    { ...makeNote("n1", "本地新版"), updatedAt: 200 },
    { ...makeNote("n2", "本地旧版"), updatedAt: 100 },
  ]);
  await importSnapshot({
    ...base,
    notes: [
      { ...makeNote("n1", "备份旧版"), updatedAt: 50 },
      { ...makeNote("n2", "备份新版"), updatedAt: 300 },
    ],
  });
  expect([(await db.notes.get("n1"))?.markdown, (await db.notes.get("n2"))?.markdown]).toEqual([
    "本地新版",
    "备份新版",
  ]);
  const scheduler = await DefaultScheduler();
  await db.cards.put({
    id: "c",
    episodeId: "e",
    front: "问题",
    back: "答案",
    dueAt: Date.now(),
    state: JSON.parse(JSON.stringify(scheduler.newCard({ now: new Date() }))),
  });
  await reviewCard("c", 3);
  expect((await db.cards.get("c"))?.dueAt).toBeGreaterThan(Date.now());
  await db.workspaces.bulkPut([
    { id: "w1", episodeId: "e", createdAt: 1 },
    { id: "w2", episodeId: "e", createdAt: 2 },
    { id: "w3", episodeId: "e", createdAt: 3 },
  ]);
  await pruneWorkspaces(2);
  expect((await db.workspaces.toArray()).map((w) => w.id).sort()).toEqual(["w2", "w3"]);
});

it("支持 Bilibili 链接解析、按段出题、无稿笔记出卡及重做保留首答与 Anki 四列导出", async () => {
  const view = {
    code: 0,
    message: "0",
    data: {
      bvid: "BV1xx411c7mD",
      title: "测试课",
      duration: 60,
      pages: [
        { cid: 1, page: 1, part: "P1", duration: 30 },
        { cid: 2, page: 2, part: "P2", duration: 60 },
      ],
    },
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes(view));
  expect(
    await getEpisode("https://www.bilibili.com/list/watchlater?bvid=BV1xx411c7mD&p=2"),
  ).toMatchObject({ id: "BV1xx411c7mD:2", page: 2, title: "P2" });
  expect(await getEpisode("BV1xx411c7mD")).toMatchObject({ id: "BV1xx411c7mD:1" });
  expect(await getEpisode("www.bilibili.com/video/BV1xx411c7mD")).toMatchObject({
    id: "BV1xx411c7mD:1",
  });
  expect(cleanTabTitle("4.ARM汇编教程_哔哩哔哩_bilibili")).toBe("4.ARM汇编教程");

  const quizJson = JSON.stringify(
    Array.from({ length: 5 }, (_, i) => ({
      prompt: `问题${i}`,
      options: ["A", "B", "C", "D"],
      answer: i === 0 ? "A" : 0,
      explanation: "解析",
      start: i === 0 ? "[00:12]" : 12,
    })),
  );
  const cardJson = (tag: string) =>
    JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ front: `${tag}${i}`, back: "答" })));
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(chatRes(`提示 [00:12]：\n\`\`\`json\n${quizJson}\n\`\`\``))
    .mockResolvedValueOnce(chatRes(cardJson("旧")))
    .mockResolvedValueOnce(chatRes(cardJson("新")))
    .mockResolvedValueOnce(chatRes(cardJson("追加")))
    .mockResolvedValueOnce(chatRes(cardJson("笔记")));
  const quiz = await generateQuiz(
    "e",
    makeTr([{ start: 12, end: 20, text: "课程内容" }]),
    cfg(),
    new AbortController().signal,
  );
  await submitQuizAnswers(quiz.id, { [quiz.questions[0]!.id]: 2, [quiz.questions[1]!.id]: 1 });
  await submitQuizAnswers(quiz.id, { [quiz.questions[0]!.id]: 0 });
  const storedQuiz = await db.quizzes.get(quiz.id);
  expect([
    storedQuiz?.firstAnswers?.[quiz.questions[0]!.id],
    storedQuiz?.answers?.[quiz.questions[0]!.id],
  ]).toEqual([2, 0]);
  // 模型全选 A 时，答案位置须轮转均衡且正确项跟随移动
  expect(quiz.questions.map((q) => q.answer)).toEqual([0, 1, 2, 3, 0]);
  expect(quiz.questions.every((q) => q.options[q.answer] === "A")).toBe(true);

  await generateCards(
    "e",
    makeTr([{ start: 1, end: 5, text: "内容" }]),
    cfg(),
    new AbortController().signal,
    false,
  );
  await generateCards(
    "e",
    makeTr([{ start: 1, end: 5, text: "内容" }]),
    cfg(),
    new AbortController().signal,
    false,
  );
  await generateCards(
    "e",
    makeTr([{ start: 1, end: 5, text: "内容" }]),
    cfg(),
    new AbortController().signal,
    true,
  );
  const allC = await db.cards.where("episodeId").equals("e").toArray();
  expect([allC.filter((c) => !c.deleted).length, allC.filter((c) => c.deleted).length]).toEqual([
    12, 6,
  ]);

  const noteCards = await generateCards(
    "e-note",
    undefined,
    cfg(),
    new AbortController().signal,
    false,
    makeNote("n-note", "## 核心机制\n\n通过 SRAM 启动。\n\n## 验证步骤\n\n观察输出。", 1, "e-note"),
  );
  expect(noteCards).toHaveLength(6);

  // 复习回查笔记小节：取卡片时间点前最近小节，图片剔除、正文限长；时间戳在标题或正文都要能定位
  // prettier-ignore
  const ctxNote = makeNote("n-ctx", "## 启动 [00:10]\n\n第一段。\n\n第二段。\n\n![画面](asset:x)\n\n## 验证 [02:00]\n\n验证段。", 1, "e-ctx");
  // prettier-ignore
  expect(noteContext([ctxNote], "e-ctx", 65)).toEqual({ heading: "启动 [00:10]", body: "第一段。\n\n第二段。" });
  expect(noteContext([ctxNote], "e-ctx", 130)?.heading).toBe("验证 [02:00]");
  expect(noteContext([ctxNote], "e-ctx", 5)).toBeUndefined();
  expect(noteContext([ctxNote], "e-ctx")).toBeUndefined();
  // prettier-ignore
  const bodyStampNote = makeNote("n-body", "## 启动流程\n\n[00:10] 上电后先拷贝。\n\n第二段。\n\n## 中断处理\n\n[02:00] 向量表就位。", 1, "e-body");
  // prettier-ignore
  expect(noteContext([bodyStampNote], "e-body", 65)).toEqual({ heading: "启动流程", body: "[00:10] 上电后先拷贝。\n\n第二段。" });
  expect(noteContext([bodyStampNote], "e-body", 130)?.heading).toBe("中断处理");
  expect(noteContext([bodyStampNote], "e-body", 5)).toBeUndefined();

  // 模糊空丢弃、有区分词的挖空与合法短答案保留
  fetchMock.mockClear();
  // prettier-ignore
  const blankJson = JSON.stringify([
    { front: "___ 是什么？", back: "答" },
    { front: "ARM 启动时 PC 寄存器指向 ___", back: "0x0" },
    { front: "R0 的值？", back: "0" },
    ...["甲", "乙", "丙", "丁"].map((t) => ({ front: `空卡${t}`, back: "答" })),
  ]);
  fetchMock.mockResolvedValueOnce(chatRes(blankJson));
  // prettier-ignore
  const filtered = await generateCards("e-blank", makeTr([{ start: 1, end: 5, text: "内容" }], "e-blank"), cfg(), new AbortController().signal);
  const fronts = filtered.map((c) => c.front);
  expect(fronts).not.toContain("___ 是什么？");
  expect(fronts).toContain("ARM 启动时 PC 寄存器指向 ___");
  expect(fronts).toContain("R0 的值？");

  // 掌握判定：首测达标还需延迟复习证据或手动标记
  // prettier-ignore
  const fullQuiz = { ...quiz, firstAnswers: Object.fromEntries(quiz.questions.map((q) => [q.id, q.answer])) };
  expect(isMasteredBy([], fullQuiz)).toBe(false);
  expect(isMasteredBy([{ ...makeNote("nm"), mark: "mastered" }], undefined)).toBe(true);
  // prettier-ignore
  // prettier-ignore
  const delayed = { ...noteCards[0]!, createdAt: Date.now() - 2 * 86_400_000, state: { reps: 2, lastReviewAt: new Date().toISOString() } } as (typeof noteCards)[number];
  expect(isMasteredBy([], fullQuiz, [delayed])).toBe(true);

  // 重置进度：回到新卡、今天到期、清历史
  const toReset = await createCard("e-reset", "重置卡", "答");
  await reviewCard(toReset.id, 3);
  await resetCard(toReset.id);
  const reset = await db.cards.get(toReset.id);
  expect((reset?.state as { reps?: number })?.reps ?? 0).toBe(0);
  expect(reset!.dueAt).toBeLessThanOrEqual(Date.now());
  expect(await db.reviews.where("cardId").equals(toReset.id).count()).toBe(0);

  // 笔记与文字稿并存时，以校对过的笔记为出题事实源
  fetchMock.mockClear();
  fetchMock.mockResolvedValueOnce(chatRes(cardJson("源")));
  // prettier-ignore
  await generateCards("e-src", makeTr([{ start: 1, end: 5, text: "ASR口语碎片" }], "e-src"), cfg(), new AbortController().signal, false, makeNote("n-src", "## 核心机制\n\n笔记中的规范表述。", 1, "e-src"));
  const srcBody = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
  expect(srcBody.messages[1].content).toContain("笔记中的规范表述");
  expect(srcBody.messages[1].content).not.toContain("ASR口语碎片");

  fetchMock.mockClear();
  fetchMock
    .mockResolvedValueOnce(chatRes(quizJson))
    .mockResolvedValueOnce(chatRes(quizJson))
    .mockResolvedValueOnce(chatRes(quizJson));
  await generateQuiz(
    "e1",
    makeTr(
      [
        { start: 1, text: "A".repeat(3800) },
        { start: 900, text: "B".repeat(600) },
      ],
      "e1",
    ),
    cfg(4096),
    new AbortController().signal,
  );
  expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string).messages[0].content).toContain(
    "生成 7 个",
  );
  expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string).messages[0].content).toContain(
    "生成 1 个",
  );

  const card = await createCard(
    "BV1xx411c7mD:1",
    "问题\n行二",
    "答",
    42,
    0.95,
    quiz.questions[0]!.id,
  );
  const tsv = cardsTsv(
    [card],
    [
      {
        id: "BV1xx411c7mD:1",
        bvid: "BV1xx411c7mD",
        cid: 1,
        page: 1,
        title: "P1",
        courseTitle: "ARM 课程",
        duration: 60,
        pages: [],
        url: "https://www.bilibili.com/video/BV1xx411c7mD/?p=1",
      },
    ],
  );
  expect(tsv).toBe(
    "问题 行二\t答\tKeJiNote::ARM_课程::P1\thttps://www.bilibili.com/video/BV1xx411c7mD/?p=1&t=42",
  );
});

it("Markdown 预处理、FSRS 首轮上限与学习日边界、以及回忆关键词对照", async () => {
  const md = preprocessMarkdown(
    "31~28 位，~~旧~~，[1:30] ![图](asset:11111111-1111-4111-8111-111111111111) 在 [01:05:30]。与 $a_1 \\le b^2$ $$\\begin{bmatrix}1&2\\\\3&4\\end{bmatrix} \\int_0^\\infty \\frac{1}{x}dx$$",
    { "11111111-1111-4111-8111-111111111111": "blob:chrome-extension://id/1" },
  );
  expect([
    md.includes("31&#126;28"),
    md.includes("~~旧~~"),
    md.includes("[1:30](#time=90) ![图](blob:chrome-extension://id/1)") &&
      md.includes('<span class="t-glue"><a href="#time=3930">01:05:30</a>。</span>'),
  ]).toEqual([true, true, true]);
  expect([
    md.includes('class="katex"'),
    md.includes('class="math-block"'),
    preprocessMarkdown("`31~28` 和 `a_1`"),
    cleanPreviewBody("- 核心 `SRAM` 在 [01:05:30] 启动"),
  ]).toEqual([true, true, "`31~28` 和 `a_1`", "核心 SRAM 在 启动"]);
  const annos = parseAnnotations("- [ ] [12:30] 待查\n- [x] [01:05:30] 已懂\n> [00:45] 旧摘录");
  expect([annos, serializeAnnotations(annos)]).toEqual([
    [
      { done: false, time: 750, text: "待查" },
      { done: true, time: 3930, text: "已懂" },
      { done: false, time: 45, text: "旧摘录" },
    ],
    "- [ ] [12:30] 待查\n- [x] [01:05:30] 已懂\n- [ ] [0:45] 旧摘录",
  ]);

  const now = new Date(2026, 11, 7, 15, 0, 0);
  const card = await createCard("e", "问", "初始化内存（RAM）", 10, 0.85);
  const easy = await scheduleNext(card, 4, 0.85, now);
  expect((easy.dueAt.getTime() - now.getTime()) / 86_400_000).toBeLessThanOrEqual(14);
  expect([easy.dueAt.getHours(), easy.dueAt.getMinutes()]).toEqual([4, 0]);
  const night = new Date(2026, 11, 7, 23, 0, 0);
  const nextDay = await scheduleNext(card, 3, 0.9, night);
  expect([nextDay.dueAt.getHours(), nextDay.dueAt.getDate() >= 8]).toEqual([4, true]);
  const preview = await previewIntervals(card, 0.85);
  expect(Object.keys(preview).sort()).toEqual(["1", "2", "3", "4"]);
  // enableFuzz 使间隔随日期浮动 ±1 天
  expect(preview[4]).toMatch(/^1[34] 天$/);
  expect(recallFeedback("把内存初始化，并设置RAM", "初始化内存，也就是 RAM")).toMatchObject({
    matched: ["RAM", "初始化内存"],
    missed: [],
  });
  expect(recallFeedback("先配置RAM", "初始化内存，也就是 RAM")).toMatchObject({
    matched: ["RAM"],
    missed: ["初始化内存"],
  });
});

it("飞书批注锚点定位、防重叠排版与旧版兼容", () => {
  const legacy = readNoteAnnos({ note: "- [ ] [01:30] 疑点\n- [x] 已懂" });
  expect(legacy.map((a) => [a.resolved, a.time, a.comments[0]?.text])).toEqual([
    [false, 90, "疑点"],
    [true, undefined, "已懂"],
  ]);
  expect([
    openAnnoCount({ note: "- [ ] [01:30] 疑点\n- [x] 已懂" }),
    openAnnoCount({ annotations: legacy }),
  ]).toEqual([1, 1]);
  const text = "第一句目标词在前面，第二句目标词在后面。";
  expect(locateAnchor(text, { quote: "目标词", prefix: "第二句", suffix: "在后面" })).toEqual([
    13, 16,
  ]);
  expect(
    layoutMarginCards([
      { id: "b", anchorTop: 120, height: 60 },
      { id: "a", anchorTop: 100, height: 80 },
      { id: "c", height: 50 },
    ]),
  ).toEqual({ a: 100, b: 190, c: 260 });
});

it("删除整门课程全部数据（含字幕闪卡复习）、清空本地表、配置脱敏与合并保留密钥", async () => {
  const ep = (id: string): Episode => ({
    id,
    bvid: id.split(":")[0]!,
    cid: 1,
    page: 1,
    title: id,
    courseTitle: id,
    duration: 60,
    pages: [],
    url: "",
  });
  await db.episodes.bulkPut(["BV1:1", "BV1:2", "BV2:1"].map(ep));
  await db.notes.bulkPut([
    makeNote("n1", "甲", 1, "BV1:1"),
    makeNote("n2", "乙", 1, "BV1:2"),
    makeNote("n3", "丙", 1, "BV2:1"),
  ]);
  await db.transcripts.bulkPut([
    makeTr([{ text: "字幕" }], "BV1:1"),
    makeTr([{ text: "保留" }], "BV2:1"),
  ]);
  await db.workspaces.put({ id: "w1", episodeId: "BV1:1", createdAt: 0 });
  await db.quizzes.put({ id: "q1", episodeId: "BV1:2", questions: [], answers: {}, updatedAt: 0 });
  await db.cards.put({
    id: "c1",
    episodeId: "BV1:1",
    front: "问",
    back: "答",
    dueAt: 0,
    state: {},
  });
  await db.reviews.put({ id: "r1", cardId: "c1", at: 0, rating: 3 });
  await db.jobs.add(createJob({ kind: "asr", episodeId: "BV1:1", state: "done" }));
  await db.chats.put({ id: "ch1", episodeId: "BV1:1", task: "ask", messages: [], updatedAt: 0 });
  await db.assets.bulkPut([
    { id: "a1", episodeId: "BV1:1", blob: new Blob(["x"]), mime: "audio/mp4", digest: "a1" },
    { id: "a2", blob: new Blob(["y"]), mime: "image/png", digest: "a2" },
  ]);
  const noteImage = await addImage(new Blob(["note-image"], { type: "image/png" }), "BV1:1");
  expect((await db.assets.get(noteImage))?.episodeId).toBe("BV1:1");
  await db.revisions.put({ id: "rv1", noteId: "n1", title: "旧", markdown: "旧", createdAt: 0 });

  await deleteEpisodeData(["BV1:1", "BV1:2"]);
  expect({
    episodes: (await db.episodes.toArray()).map((e) => e.id),
    notes: (await db.notes.toArray()).map((n) => n.id),
    transcripts: (await db.transcripts.toArray()).map((t) => t.episodeId),
    assets: (await db.assets.toArray()).map((a) => a.id),
    cleared: await Promise.all(
      [db.workspaces, db.quizzes, db.cards, db.reviews, db.jobs, db.chats, db.revisions].map((t) =>
        t.count(),
      ),
    ),
  }).toEqual({
    episodes: ["BV2:1"],
    notes: ["n3"],
    transcripts: ["BV2:1"],
    assets: ["a2"],
    cleared: [0, 0, 0, 0, 0, 0, 0],
  });
  expect(Object.keys(await capture())).not.toContain("settings");

  const settings = structuredClone(defaultSettings);
  settings.model = { ...settings.model, url: "https://model.test/v1", key: "mk" };
  settings.asr.key = "ak";
  settings.webdav = { url: "https://dav.test/f.json", username: "u", password: "pw", auto: false };
  const safe = validateSnapshot(
    JSON.parse(JSON.stringify(await capture({ settings, theme: "dark" }))),
  );
  expect([safe.settings?.model.key, safe.settings?.webdav.password, safe.theme]).toEqual([
    "",
    "",
    "dark",
  ]);
  const full = await capture({ settings, includeSecrets: true, theme: "light" });
  expect([full.settings?.model.key, full.settings?.webdav.password]).toEqual(["mk", "pw"]);
  expect(() => validateSnapshot({ ...full, theme: "blue" })).toThrow("主题");
  expect(normalizeSettings({ model: { key: 1, mode: "audio" } })).toMatchObject({
    model: { key: "", mode: "text" },
  });
  expect(
    normalizeSettings({ model: { provider: "gemini" }, asr: { provider: "ollama" } }),
  ).toMatchObject({ model: { provider: "openai" }, asr: { provider: "ollama" } });
  expect(normalizeSettings({ model: { provider: "whisper" } }).model.provider).toBe("openai");
  expect(normalizeSettings({ asr: { provider: "openai" } }).asr.provider).toBe("openai");
  // 半输入或非 HTTPS 的地址原样保留，导出与导入都不因此失败。
  const partial = normalizeSettings({ model: { url: "http://remote.test/v1" } });
  expect(partial.model.url).toBe("http://remote.test/v1");
  const exported = await capture({
    settings: { ...partial, model: { ...partial.model, key: "" } },
  });
  expect(exported.settings?.model.url).toBe("http://remote.test/v1");
  expect(validateSnapshot(JSON.parse(JSON.stringify(exported))).settings?.model.url).toBe(
    "http://remote.test/v1",
  );
  const blank = structuredClone(defaultSettings);
  const key = (url: string) =>
    mergeImportedSettings(settings, { ...blank, model: { ...settings.model, url, key: "" } }).model
      .key;
  expect([key(settings.model.url), key("https://other.test/v1")]).toEqual(["mk", ""]);
  expect(key(`${settings.model.url}/`)).toBe("mk");

  await clearAllLocalDb();
  expect(await Promise.all(db.tables.map((t) => t.count()))).toEqual(db.tables.map(() => 0));
  expect(await db.sync.get("webdav")).toBeUndefined();
});

it("清空本机内容时保留 WebDAV 同步基线", async () => {
  await db.sync.put({ id: "webdav", url: "https://dav.test/f.json", baseline: "{}", updatedAt: 1 });
  await db.notes.put(makeNote("n9"));
  await clearAllLocalDb();
  expect([await db.notes.count(), (await db.sync.get("webdav"))?.baseline]).toEqual([0, "{}"]);
});

it("图片按分集归属，跨讲复用不改写归属", async () => {
  const own = await addImage(new Blob(["p"], { type: "image/png" }), "e1");
  expect((await db.assets.get(own))?.episodeId).toBe("e1");
  expect(await addImage(new Blob(["p"], { type: "image/png" }), "e2")).not.toBe(own);
  expect((await db.assets.get(own))?.episodeId).toBe("e1");
  expect(await addImage(new Blob(["p"], { type: "image/png" }))).not.toBe(own);
  const loose = await addImage(new Blob(["q"], { type: "image/png" }));
  expect(await addImage(new Blob(["q"], { type: "image/png" }), "e1")).not.toBe(loose);
  expect((await db.assets.get(loose))?.episodeId).toBeUndefined();
});

it("清空本机内容后同步会把删除推送到远端，而不是拉回本地", async () => {
  await db.notes.put(makeNote("n1", "将被清空"));
  const baseline = await capture();
  await db.sync.put({
    id: "webdav",
    url: "https://dav.test/f.json",
    baseline: JSON.stringify(baseline),
    updatedAt: 1,
  });
  await clearAllLocalDb();
  expect(await db.notes.count()).toBe(0);
  const put = vi.fn(async (body: string) => {
    expect(JSON.parse(body).notes).toEqual([]);
    return new Response(null, { status: 204 });
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, o) =>
    o?.method === "PUT"
      ? (await put(String(o.body)), new Response(null, { status: 204 }))
      : jsonRes(baseline, 200, { ETag: '"v1"' }),
  );
  await syncWebdav({ url: "https://dav.test/f.json", username: "u", password: "p", auto: false });
  expect(put).toHaveBeenCalled();
  expect(await db.notes.count()).toBe(0);
});
