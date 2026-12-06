import { browser } from "wxt/browser";
import { db, saveNote } from "../../lib/db";
import { getModelConfig, getSettings } from "../../lib/settings";
import { keyframes, mediaClip, speechBatches } from "../../lib/media";
import { dedupeTranscriptOverlap, sentences, transcribe } from "../../lib/asr";
import { chat, noteInstruction, transcriptChunks, type Content } from "../../lib/model";
import { generateCards, generateQuiz } from "../../lib/learn";
import { syncWebdav } from "../../lib/sync";
import { markSubtitleOverlaps } from "../../lib/subtitles";
import type { Job } from "../../lib/types";

let running = false;
let controller: AbortController | undefined;
let activeId = "";
let cancelled = false;
const visualPrompt = "你是课程笔记编辑。根据提供的课程关键帧或视频片段，只提取画面中可见的界面、代码、板书、图表和演示步骤，不重复文字稿已有结论，不编造。输出简洁中文 Markdown，标题层级使用“## ”。";

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "run") void drain();
  if (message?.type === "cancel" && message.id === activeId) {
    cancelled = true;
    controller?.abort();
    void db.jobs.update(activeId, { phase: "正在停止", percent: undefined, stage: "正在识别最后一段音频…", updatedAt: Date.now() });
  }
});

async function stage(job: Job, value: Partial<Job>): Promise<Job> {
  const updated = { ...job, ...value, updatedAt: Date.now() };
  await db.jobs.put(updated);
  return updated;
}

const cancelledJob = (job: Job) =>
  stage(job, {
    state: "cancelled", phase: "已停止转写", percent: undefined,
    stage: job.resultId && job.completed ? "已停止转写，已保留前面识别到的文字" : "已停止转写",
  });

async function processAsr(job: Job): Promise<Job> {
  const episode = job.episodeId && (await db.episodes.get(job.episodeId));
  if (!episode) throw new Error("任务分集不存在。");
  const config = { ...(await getSettings()).asr, ...job.asrConfig };
  let transcript = job.resultId ? await db.transcripts.get(job.resultId) : undefined;
  if (!transcript) {
    const now = Date.now();
    transcript = { id: crypto.randomUUID(), episodeId: episode.id, source: "asr", segments: [], revision: 1, createdAt: now, updatedAt: now };
    await db.transcripts.put(transcript);
    job = await stage(job, { resultId: transcript.id });
  }
  const report = async (phase: string, text: string, percent?: number) => (job = await stage(job, { phase, percent, stage: text }));
  const batches = await speechBatches(episode, report);
  let done = 0, previous = "", found = transcript.segments.length > 0;
  for (const batch of batches) {
    if (cancelled) break;
    if (batch.index < job.completed) { done = batch.index + 1; continue; }
    controller = new AbortController();
    let result;
    try { result = await transcribe(batch, config, controller.signal); }
    catch (error) {
      if (cancelled) break;
      throw new Error(`第 ${batch.index + 1}/${batch.total} 段转写失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (cancelled) break;
    const text = batch.padPrev && previous ? dedupeTranscriptOverlap(previous, result.text) : result.text;
    previous = batch.padNext ? result.text : "";
    const cues = result.cues.length
      ? result.cues.map((cue) => ({
          ...cue,
          start: Math.max(batch.start, Math.min(batch.end, Math.round((batch.from + (cue.start ?? 0)) * 100) / 100)),
          end: Math.max(batch.start, Math.min(batch.end, Math.round((batch.from + (cue.end ?? cue.start ?? 0)) * 100) / 100)),
        }))
      : sentences(text, batch.start, batch.end).map((segment) => ({ ...segment, review: "分段估算时间，请校对后导出" }));
    done = batch.index + 1;
    if (cues.length) found = true;
    transcript = { ...transcript, language: result.language || transcript.language, segments: markSubtitleOverlaps([...transcript.segments, ...cues]), revision: transcript.revision + 1, updatedAt: Date.now() };
    const percent = batch.total > 1 ? Math.min(100, Math.round((done / batch.total) * 100)) : undefined;
    await db.transaction("rw", db.transcripts, db.jobs, async () => {
      await db.transcripts.put(transcript!);
      job = await stage(job, {
        completed: done, total: batch.total, phase: "语音识别中", percent,
        stage: batch.total > 1 ? `已完成 ${done} / ${batch.total} 个音频分段` : "已获取音轨，正在发送至语音识别服务…",
      });
    });
  }
  if (cancelled) return cancelledJob(job);
  if (!found) throw new Error("语音识别接口返回成功，但没有识别到文字。");
  const text = transcript.segments.map((segment) => segment.text).join("\n");
  const language = transcript.language ? `，检测语言：${transcript.language}` : "";
  return stage(job, { state: "done", total: batches.length, phase: "转写完成", percent: 100, stage: `已识别 ${transcript.segments.length.toLocaleString("zh-CN")} 个片段 · ${text.length.toLocaleString("zh-CN")} 字${language}` });
}

async function processNote(job: Job): Promise<Job> {
  const note = job.noteId && (await db.notes.get(job.noteId));
  if (!note) throw new Error("目标笔记不存在。");
  const episode = await db.episodes.get(note.episodeId);
  if (!episode) throw new Error("任务分集不存在。");
  const transcript = note.transcriptId ? await db.transcripts.get(note.transcriptId) : undefined;
  if (transcript && transcript.revision !== note.sourceRevision) throw new Error("笔记引用的文字稿版本已失效。");
  const config = await getModelConfig(job.modelConfig);
  if (!config.key && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(config.url))
    throw new Error("后台没有读到本机设置里的 API Key，请回到设置页重新保存后再生成。");
  if (!transcript && config.mode !== "omni") throw new Error("请先获取文字稿。");
  const instruction = job.mediaOnly
    ? visualPrompt
    : `${noteInstruction(note.kind, note.customPrompt || "")}${config.prompt?.trim() ? `额外要求：${config.prompt.trim()}` : ""}`;
  const maxChars = Math.max(3000, Math.min(36000, Math.floor(config.contextTokens * 1.4) - 5000));
  const chunks = transcript && !job.mediaOnly ? transcriptChunks(transcript, maxChars) : [];
  const mediaCount = config.mode === "image" ? Math.ceil(episode.duration / 480) : config.mode === "video" || config.mode === "omni" ? Math.ceil(episode.duration / 30) : 0;
  if (job.mediaOnly && !mediaCount) throw new Error("当前模型能力不支持画面分析，请在设置中切换到支持图片或视频的能力。");
  if (!chunks.length && !mediaCount) throw new Error("没有可用素材。");
  const parts = [...(job.parts || [])];
  let index = Math.min(parts.length, chunks.length);
  while (index < chunks.length) {
    if (cancelled) return cancelledJob(job);
    const end = Math.min(index + config.parallel, chunks.length);
    job = await stage(job, { stage: `整理素材 ${index + 1}–${end}/${chunks.length}`, total: chunks.length });
    controller = new AbortController();
    const answers = await Promise.all(chunks.slice(index, end).map((chunk, offset) =>
      chat(config, instruction, `课程：${note.title}\n素材 ${index + offset + 1}/${chunks.length}：\n${chunk}`, controller!.signal),
    ));
    if (cancelled) return cancelledJob(job);
    parts.push(...answers);
    index = end;
    job = await stage(job, { parts, completed: parts.length });
  }
  for (let i = Math.max(0, parts.length - chunks.length); i < mediaCount; i++) {
    if (cancelled) return cancelledJob(job);
    const step = config.mode === "image" ? 480 : 30;
    const start = i * step, end = Math.min(episode.duration, start + step);
    job = await stage(job, { stage: `分析画面 ${i + 1}/${mediaCount}`, total: chunks.length + mediaCount });
    const excerpt = transcript?.segments.filter((item) => item.start !== undefined && item.start >= start && item.start < end).map((item) => item.text).join("\n") || "";
    const hint = chunks.length ? `仅供定位画面主题，不要复述文字稿：\n${excerpt.slice(0, 1500)}` : excerpt;
    let content: Content;
    if (config.mode === "image") {
      const times = Array.from({ length: Math.ceil((end - start) / 60) }, (_, offset) => Math.min(episode.duration - 0.1, start + offset * 60 + 30));
      const images = await keyframes(episode, times);
      content = [{ type: "text", text: `时间 ${start}–${end} 秒的课程关键帧。整理画面中的知识信息，不臆测没有看见的内容。\n${hint}` }, ...images.map((url) => ({ type: "image_url" as const, image_url: { url } }))];
    } else {
      const url = await mediaClip(episode, start, end, config.mode === "omni");
      content = [{ type: "text", text: `时间 ${start}–${end} 秒的课程视频。${config.mode === "video" ? "视频没有音轨，请结合文字稿整理。" : "请同时理解画面和声音。"}\n${hint}` }, { type: "video_url", video_url: { url, fps: 1 } }];
    }
    controller = new AbortController();
    const answer = await chat(config, job.mediaOnly || chunks.length ? visualPrompt : instruction, content, controller.signal);
    if (cancelled) return cancelledJob(job);
    parts.push(answer);
    job = await stage(job, { parts, completed: parts.length });
  }
  let combined = parts.join("\n\n");
  for (let pass = 0; parts.length > 1 && pass < 2; pass++) {
    const groups: string[] = [];
    let current = "";
    for (const part of combined.split("\n\n")) {
      if (current.length + part.length > maxChars && current) { groups.push(current); current = ""; }
      current += `${part}\n\n`;
    }
    if (current) groups.push(current);
    const parallel = Math.max(1, config.parallel);
    const results: string[] = [];
    for (let i = 0; i < groups.length; i += parallel) {
      if (cancelled) return cancelledJob(job);
      const end = Math.min(i + parallel, groups.length);
      job = await stage(job, { stage: groups.length > 1 ? `整合笔记 ${i + 1}–${end}/${groups.length}` : "整合笔记" });
      controller = new AbortController();
      results.push(...await Promise.all(groups.slice(i, end).map((group) => chat(
        config, instruction,
        `合并并去重以下分段笔记，整合重复知识点与画面补充，去除“片段/素材”措辞，保留完整结构与关键 [分:秒] 时间戳：\n${group}`,
        controller!.signal,
      ))));
    }
    combined = results.join("\n\n");
    if (groups.length === 1 || combined.length > maxChars) break;
  }
  if (cancelled) return cancelledJob(job);
  const markdown = job.mediaOnly ? `${note.markdown.trimEnd()}\n\n${combined}` : combined;
  job = await stage(job, { output: markdown, stage: "保存笔记" });
  await saveNote({ ...note, markdown, model: config.model, state: "done" }, job.inputRevision ?? note.revision, job.id);
  return stage(job, { state: "done", stage: job.mediaOnly ? "画面分析已补充" : "笔记已生成" });
}

async function processStudy(job: Job): Promise<Job> {
  if (!job.episodeId) throw new Error("任务分集不存在。");
  const transcript = job.resultId ? await db.transcripts.get(job.resultId) : undefined;
  if (!transcript) throw new Error("请先获取文字稿。");
  if (transcript.revision !== job.inputRevision) throw new Error("题目引用的文字稿版本已更新，请重新生成。");
  controller = new AbortController();
  const config = await getModelConfig(job.modelConfig);
  if (job.kind === "quiz") await generateQuiz(job.episodeId, transcript, config, controller.signal);
  else await generateCards(job.episodeId, transcript, config, controller.signal, !!job.append);
  if (cancelled) return cancelledJob(job);
  return stage(job, { state: "done", stage: job.kind === "quiz" ? "自测已生成" : "闪卡已生成" });
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (true) {
      const next = await db.jobs.where("state").equals("queued").first();
      if (!next) break;
      activeId = next.id;
      cancelled = false;
      let job = await stage(next, { state: "running", stage: next.kind === "asr" ? "正在准备本节音轨…" : "准备素材" });
      try {
        if (job.kind === "asr") job = await processAsr(job);
        else if (job.kind === "note") job = await processNote(job);
        else if (job.kind === "quiz" || job.kind === "cards") job = await processStudy(job);
        else if (job.kind === "sync") { await syncWebdav((await getSettings()).webdav); job = await stage(job, { state: "done", stage: "同步完成" }); }
        else throw new Error("此任务类型尚未接入执行器。");
      } catch (error) {
        const isCancelled = cancelled || (await db.jobs.get(job.id))?.state === "cancelled";
        const state = isCancelled ? "cancelled" : job.completed ? "partial" : "failed";
        const reason = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/i, "");
        job = await stage((await db.jobs.get(job.id)) ?? job, {
          state, phase: job.kind === "asr" ? (isCancelled ? "已停止转写" : "转写失败") : undefined, percent: undefined,
          stage: job.kind !== "asr" ? (isCancelled ? "已取消" : "执行失败") : isCancelled ? (job.completed ? "已停止转写，已保留前面识别到的文字" : "已停止转写") : `转写失败：${reason}${job.completed ? "（已保留前面识别到的文字）" : ""}`,
          error: isCancelled ? undefined : reason,
        });
        if (job.kind === "note" && job.noteId) await db.notes.update(job.noteId, { state, updatedAt: Date.now() });
      } finally {
        cancelled = false; controller = undefined; activeId = "";
      }
    }
  } finally {
    running = false;
    void browser.runtime.sendMessage({ type: "idle" });
  }
}

void drain();
