import { browser } from "wxt/browser";
import { db, saveNote } from "../../lib/db";
import { addImage } from "../../lib/assets";
import { getModelConfig, getSettings } from "../../lib/settings";
import { keyframeBlob, keyframes, mediaClip, speechBatches } from "../../lib/media";
import { clipCues, dedupeTranscriptOverlap, sentences } from "../../lib/asr";
import {
  enforceNoteLimits,
  markUnverifiedTokens,
  noteInstruction,
  transcriptChunks,
} from "../../lib/markdown";
import { chat, mediaSupport, modeAllowed, transcribe, type Part } from "../../lib/llm";
import { generateCards, generateQuiz } from "../../lib/learn";
import { syncWebdav } from "../../lib/sync";
import { clock, markSubtitleOverlaps } from "../../lib/subtitles";
import type { Job, Transcript } from "../../lib/types";

let running = false;
let controller: AbortController | undefined;
let activeId = "";
let cancelled = false;
const visualPrompt =
  "你是课程笔记编辑。根据提供的课程关键帧或视频片段，提取画面中可见的界面、代码、板书、图表和演示步骤，不重复文字稿已有结论，不编造。若提供多帧编号，先在首行输出 [选帧:N] 选出最有板书/代码价值的一帧，再直接从 “## ” 小节标题开始输出中文 Markdown；若仅为讲师人脸或无新信息，只回复“无有效画面”。";

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "run") void drain();
  if (message?.type === "cancel" && message.id === activeId) {
    cancelled = true;
    controller?.abort();
    void db.jobs.update(activeId, {
      phase: "正在停止",
      percent: undefined,
      stage: "正在识别最后一段音频…",
      updatedAt: Date.now(),
    });
  }
});

async function stage(job: Job, value: Partial<Job>): Promise<Job> {
  const updated = { ...job, ...value, updatedAt: Date.now() };
  const { id, ...changes } = updated;
  if (!(await db.jobs.update(id, changes))) throw new Error("任务记录已被删除，已停止执行。");
  return updated;
}

function cancelledJob(job: Job): Promise<Job> {
  return stage(job, {
    state: "cancelled",
    phase: "已停止转写",
    percent: undefined,
    stage: job.resultId && job.completed ? "已停止转写，已保留前面识别到的文字" : "已停止转写",
  });
}

async function processAsr(job: Job): Promise<Job> {
  const episode = job.episodeId && (await db.episodes.get(job.episodeId));
  if (!episode) throw new Error("任务分集不存在。");
  const config = { ...(await getSettings()).asr, ...job.asrConfig };
  let transcript = job.resultId ? await db.transcripts.get(job.resultId) : undefined;
  if (!transcript) {
    const now = Date.now();
    const created: Transcript = {
      id: crypto.randomUUID(),
      episodeId: episode.id,
      source: "asr",
      segments: [],
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    job = await db.transaction("rw", db.transcripts, db.jobs, async () => {
      await db.transcripts.put(created);
      return stage(job, { resultId: created.id });
    });
    transcript = created;
  }
  const report = async (phase: string, text: string, percent?: number) =>
    (job = await stage(job, { phase, percent, stage: text }));
  const batches = await speechBatches(episode, report);
  let done = 0;
  let previous = "";
  let found = transcript.segments.length > 0;
  for (const batch of batches) {
    if (cancelled) break;
    if (batch.index < job.completed) {
      done = batch.index + 1;
      continue;
    }
    controller = new AbortController();
    let result;
    try {
      result = await transcribe(batch, config, controller.signal);
    } catch (error) {
      if (cancelled) break;
      throw new Error(
        `第 ${batch.index + 1}/${batch.total} 段转写失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (cancelled) break;
    const text =
      batch.padPrev && previous ? dedupeTranscriptOverlap(previous, result.text) : result.text;
    previous = batch.padNext ? result.text : "";
    const estimated = !result.cues.length;
    const cues = estimated ? sentences(text, batch.start, batch.end) : clipCues(result.cues, batch);
    done = batch.index + 1;
    if (cues.length) found = true;
    transcript = {
      ...transcript,
      language: result.language || transcript.language,
      estimated: transcript.estimated || estimated,
      segments: markSubtitleOverlaps([...transcript.segments, ...cues]),
      revision: transcript.revision + 1,
      updatedAt: Date.now(),
    };
    const percent =
      batch.total > 1 ? Math.min(100, Math.round((done / batch.total) * 100)) : undefined;
    await db.transaction("rw", db.transcripts, db.jobs, async () => {
      await db.transcripts.put(transcript!);
      job = await stage(job, {
        completed: done,
        total: batch.total,
        phase: "语音识别中",
        percent,
        stage:
          batch.total > 1
            ? `已完成 ${done} / ${batch.total} 个音频分段`
            : "已获取音轨，正在发送至语音识别服务…",
      });
    });
  }
  if (cancelled) return cancelledJob(job);
  if (!found) throw new Error("语音识别接口返回成功，但没有识别到文字。");
  const fullText = transcript.segments.map((s) => s.text).join("\n");
  const lang = transcript.language ? `，检测语言：${transcript.language}` : "";
  return stage(job, {
    state: "done",
    total: batches.length,
    phase: "转写完成",
    percent: 100,
    stage: `已识别 ${transcript.segments.length.toLocaleString("zh-CN")} 个片段 · ${fullText.length.toLocaleString("zh-CN")} 字${lang}`,
  });
}

async function processNote(job: Job): Promise<Job> {
  const note = job.noteId && (await db.notes.get(job.noteId));
  if (!note) throw new Error("目标笔记不存在。");
  const episode = await db.episodes.get(note.episodeId);
  if (!episode) throw new Error("任务分集不存在。");
  const transcript = note.transcriptId ? await db.transcripts.get(note.transcriptId) : undefined;
  if (transcript && transcript.revision !== note.sourceRevision)
    throw new Error("笔记引用的文字稿版本已失效。");
  const config = await getModelConfig(job.modelConfig);
  if (!config.key && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(config.url))
    throw new Error("后台没有读到本机设置里的 API Key，请回到设置页重新保存后再生成。");
  if (!transcript && config.mode !== "omni") throw new Error("请先获取文字稿。");
  const instruction = job.mediaOnly
    ? visualPrompt
    : `${noteInstruction(note.kind, note.customPrompt || "")}${config.prompt?.trim() ? `额外要求：${config.prompt.trim()}` : ""}`;
  const maxChars = Math.max(3000, Math.min(36000, Math.floor(config.contextTokens * 1.4) - 5000));
  const chunks = transcript && !job.mediaOnly ? transcriptChunks(transcript, maxChars) : [];
  const step = config.mode === "image" ? 480 : 30;
  // 画面相关性闸门：无文字稿时用本讲标题与已有小节主题约束，讲外画面直接丢弃
  // prettier-ignore
  const heads = (note.markdown.match(/^## .+$/gm) || []).map((h) => h.slice(3).replace(/\[[\d:]+\]/g, ""));
  const topics = heads.slice(0, 10).join("、");
  // prettier-ignore
  const relevance = chunks.length ? "" : `本讲主题：${episode.title}${topics ? `；已整理小节：${topics}` : ""}。画面须与本讲主题直接相关（课程界面/代码/板书/图表）；无关画面只回复“无有效画面”。`;
  const mediaCount = modeAllowed(config.mode, mediaSupport(config.provider))
    ? Math.ceil(episode.duration / step)
    : 0;
  if (job.mediaOnly && !mediaCount)
    throw new Error("当前模型能力不支持画面分析，请在设置中切换到支持图片或视频的能力。");
  if (!chunks.length && !mediaCount) throw new Error("没有可用素材。");
  const totalSteps = chunks.length + mediaCount + (chunks.length + mediaCount > 1 ? 1 : 0);
  const pct = (done: number) => Math.min(99, Math.round((done / totalSteps) * 100));
  const parts = [...(job.parts || [])];
  let index = Math.min(parts.length, chunks.length);
  while (index < chunks.length) {
    if (cancelled) return cancelledJob(job);
    const end = Math.min(index + config.parallel, chunks.length);
    job = await stage(job, {
      stage: `整理文本 ${index + 1}–${end}/${chunks.length}`,
      total: totalSteps,
      percent: pct(parts.length),
    });
    controller = new AbortController();
    const answers = await Promise.all(
      chunks
        .slice(index, end)
        .map((chunk, offset) =>
          chat(
            config,
            instruction,
            `要求：${instruction}\n\n课程：${note.title}\n分段 ${index + offset + 1}/${chunks.length}：\n${chunk}`,
            controller!.signal,
          ),
        ),
    );
    if (cancelled) return cancelledJob(job);
    parts.push(...answers);
    index = end;
    job = await stage(job, { parts, completed: parts.length, percent: pct(parts.length) });
  }
  let skipped = 0;
  for (let i = Math.max(0, parts.length - chunks.length); i < mediaCount; i++) {
    if (cancelled) return cancelledJob(job);
    const start = i * step;
    const end = Math.min(episode.duration, start + step);
    job = await stage(job, {
      stage: `分析画面 ${i + 1}/${mediaCount}`,
      total: totalSteps,
      percent: pct(parts.length),
    });
    const excerpt =
      transcript?.segments
        .filter((item) => item.start !== undefined && item.start >= start && item.start < end)
        .map((item) => item.text)
        .join("\n") || "";
    const hint = chunks.length
      ? `仅供定位画面主题，不要复述文字稿：\n${excerpt.slice(0, 1500)}`
      : excerpt;
    let content: Part[];
    let mid = 0;
    if (config.mode === "image") {
      const times = Array.from({ length: Math.ceil((end - start) / 60) }, (_, offset) =>
        Math.min(episode.duration - 0.1, start + offset * 60 + 30),
      );
      mid = times[Math.floor(times.length / 2)] ?? start;
      const frameList = times.map((t, k) => `帧${k + 1}[${clock(t)}]`).join("、");
      const images = await keyframes(episode, times);
      content = [
        {
          type: "text",
          text: `时间 ${clock(start)}–${clock(end)} 的课程关键帧（${frameList}）。整理画面代码/板书/图表信息，首选最清晰的板书帧并在首行写 [选帧:N]，不臆测没看见的内容；若仅为讲师人脸或无新信息，只回复“无有效画面”。${relevance ? `\n${relevance}` : ""}\n${hint}`,
        },
        ...images.map((url) => ({ type: "image" as const, url })),
      ];
    } else {
      const url = await mediaClip(episode, start, end, config.mode === "omni");
      content = [
        {
          type: "text",
          text: `时间 ${clock(start)}–${clock(end)} 的课程视频。${config.mode === "video" ? "视频没有音轨，请结合文字稿整理。" : "请同时理解画面和声音。"}${relevance ? `\n${relevance}` : ""}\n${hint}`,
        },
        { type: "video", url, fps: 1 },
      ];
    }
    controller = new AbortController();
    let answer = await chat(
      config,
      job.mediaOnly || chunks.length ? visualPrompt : instruction,
      content,
      controller.signal,
    );
    if (cancelled) return cancelledJob(job);
    const pick = answer.match(/^\s*\[选帧\s*[:：]\s*(\d+)\]/m);
    const chosen =
      pick && config.mode === "image"
        ? Math.min(episode.duration - 0.1, start + (Math.max(1, Number(pick[1])) - 1) * 60 + 30)
        : mid;
    answer = answer.replace(/^\s*\[选帧\s*[:：]\s*\d+\]\s*\n?/gm, "").trim();
    if (config.mode === "image" && answer && !/无有效画面/i.test(answer)) {
      const blob = await keyframeBlob(episode, chosen).catch(() => undefined);
      if (blob)
        answer = `${answer}\n\n![课程画面 ${clock(chosen)}](asset:${await addImage(blob, job.episodeId)})`;
    }
    const blank = /无有效画面/i.test(answer);
    parts.push(blank ? "" : answer);
    if (blank && !job.mediaOnly) skipped += 1;
    job = await stage(job, { parts, completed: parts.length, percent: pct(parts.length) });
  }
  let combined = parts.filter(Boolean).join("\n\n");
  for (let pass = 0; parts.filter(Boolean).length > 1 && pass < 3; pass++) {
    const groups: string[] = [];
    let current = "";
    for (const part of combined.split("\n\n")) {
      if (current.length + part.length > maxChars && current) {
        groups.push(current);
        current = "";
      }
      current += `${part}\n\n`;
    }
    if (current) groups.push(current);
    if (groups.length > 1 && pass === 2) {
      const budget = Math.floor(maxChars / groups.length);
      groups.splice(0, groups.length, groups.map((g) => g.slice(0, budget)).join("\n\n"));
    }
    const parallel = Math.max(1, config.parallel);
    const results: string[] = [];
    for (let i = 0; i < groups.length; i += parallel) {
      if (cancelled) return cancelledJob(job);
      const end = Math.min(i + parallel, groups.length);
      job = await stage(job, {
        stage: groups.length > 1 ? `整合提炼笔记 ${i + 1}–${end}/${groups.length}` : "整合提炼笔记",
        percent: pct(chunks.length + mediaCount),
      });
      controller = new AbortController();
      results.push(
        ...(await Promise.all(
          groups
            .slice(i, end)
            .map((group) =>
              chat(
                config,
                instruction,
                `要求：${instruction}\n合并提炼以下分段笔记为单篇结构，严格按时间先后排列，严禁首尾重复拼接或输出“# 总标题”，直接从 “## ” 开始，保留有价值的 [分:秒]、核心代码与图片引用（asset:...），严格控制篇幅与小节数上限：\n${group}`,
                controller!.signal,
              ),
            ),
        )),
      );
    }
    combined = results.join("\n\n");
    if (groups.length === 1) break;
  }
  if (cancelled) return cancelledJob(job);
  const raw = job.mediaOnly ? `${note.markdown.trimEnd()}\n\n${combined}` : combined;
  const asrText = transcript?.segments.map((s) => s.text).join("\n") ?? "";
  const checked = markUnverifiedTokens(raw, asrText);
  const limited = job.mediaOnly
    ? { markdown: checked, truncated: false }
    : enforceNoteLimits(checked, note.kind);
  const markdown = limited.markdown;
  job = await stage(job, { output: markdown, stage: "保存笔记", percent: 99 });
  await saveNote(
    { ...note, markdown, model: config.model, state: "done" },
    job.inputRevision ?? note.revision,
    job.id,
  );
  const estimatedCues = transcript?.estimated ? "；时间轴为分段估算，导出字幕前请校对" : "";
  return stage(job, {
    state: "done",
    percent: 100,
    stage: job.mediaOnly
      ? "画面分析已补充"
      : `笔记已生成${limited.truncated ? "（超出篇幅上限，已截断并标注）" : ""}${skipped ? `，有 ${skipped} 段画面未提取到有效信息` : ""}${estimatedCues}`,
  });
}

async function processStudy(job: Job): Promise<Job> {
  if (!job.episodeId) throw new Error("任务分集不存在。");
  const episode = await db.episodes.get(job.episodeId);
  const transcript = job.resultId ? await db.transcripts.get(job.resultId) : undefined;
  if (transcript && job.inputRevision !== undefined && transcript.revision !== job.inputRevision)
    throw new Error("题目引用的文字稿版本已更新，请重新生成。");
  controller = new AbortController();
  const settings = await getSettings();
  const config = { ...settings.model, ...job.modelConfig, key: settings.model.key };
  const epNotes = (await db.notes.where("episodeId").equals(job.episodeId).toArray()).filter(
    (n) => !n.deleted && n.state === "done" && n.markdown.trim(),
  );
  const note = epNotes.find((n) => n.kind === "detailed") || epNotes[0];
  if (!transcript && !note) throw new Error("请先获取文字稿或生成课程笔记。");
  if (job.kind === "quiz")
    await generateQuiz(
      job.episodeId,
      transcript,
      config,
      controller.signal,
      note,
      episode?.duration,
    );
  else
    await generateCards(
      job.episodeId,
      transcript,
      config,
      controller.signal,
      !!job.append,
      note,
      settings.study.retention,
      episode?.duration,
    );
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
      let job = next;
      try {
        job = await stage(next, {
          state: "running",
          stage: next.kind === "asr" ? "正在准备本节音轨…" : "准备素材",
        });
        if (job.kind === "asr") job = await processAsr(job);
        else if (job.kind === "note") job = await processNote(job);
        else if (job.kind === "quiz" || job.kind === "cards") job = await processStudy(job);
        else if (job.kind === "sync") {
          await syncWebdav((await getSettings()).webdav);
          job = await stage(job, { state: "done", stage: "同步完成" });
        } else throw new Error("此任务类型尚未接入执行器。");
      } catch (error) {
        const latest = await db.jobs.get(job.id);
        if (!latest) continue;
        const isCancelled = cancelled || latest.state === "cancelled";
        const state = isCancelled ? "cancelled" : latest.completed ? "partial" : "failed";
        const reason = (error instanceof Error ? error.message : String(error)).replace(
          /^Error:\s*/i,
          "",
        );
        // 任务行已被删除时 stage 会抛错，此时不再写回；但笔记状态写入失败必须暴露。
        const kept = await stage(latest, {
          state,
          phase: latest.kind === "asr" ? (isCancelled ? "已停止转写" : "转写失败") : undefined,
          percent: undefined,
          stage:
            latest.kind !== "asr"
              ? isCancelled
                ? "已取消"
                : "执行失败"
              : isCancelled
                ? latest.completed
                  ? "已停止转写，已保留前面识别到的文字"
                  : "已停止转写"
                : `转写失败：${reason}${latest.completed ? "（已保留前面识别到的文字）" : ""}`,
          error: isCancelled ? undefined : reason,
        }).catch(() => null);
        if (kept && latest.kind === "note" && latest.noteId)
          await db.notes.update(latest.noteId, { state, updatedAt: Date.now() });
      } finally {
        cancelled = false;
        controller = undefined;
        activeId = "";
      }
    }
  } finally {
    running = false;
    void browser.runtime.sendMessage({ type: "idle" });
  }
}

void drain();
