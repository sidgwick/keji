<script lang="ts">
  import { onMount, tick } from "svelte";
  import { icon } from "./icons";
  import { chat, mediaSupport, modeAllowed, type ChatTurn, type Content } from "../lib/llm";
  import { getModelConfig } from "../lib/settings";
  import { db, saveNote } from "../lib/db";
  import { keyframes, mediaClip } from "../lib/media";
  import { clock, parseClock, stamped } from "../lib/subtitles";
  import type { ChatMessage, ChatProviderId, Episode, Mode, Note, Transcript } from "../lib/types";

  type DiffLine = { kind: "ctx" | "add" | "del"; text: string };
  type Draft = { task: "ask" | "feynman" | "revise"; text: string; auto?: boolean } | null;

  export let note: Note | undefined;
  export let transcript: Transcript | undefined;
  export let episode: Episode;
  export let modelMode: Mode = "text";
  export let modelProvider: ChatProviderId = "openai";
  export let noteKindLabel = "笔记";
  export let headings: string[] = [];
  export let siblingNotes: { episodeId: string; label: string; markdown: string }[] = [];
  export let draft: Draft = null;
  export let renderMarkdown: (text: string) => string;
  export let onNotify: (text: string) => void;
  export let onTimeLink: (node: HTMLElement) => { destroy: () => void };
  export let onSyncTime: () => Promise<number | undefined>;
  export let onSaveAnnotation: (text: string) => Promise<void> | void;
  export let onDraftCard: (front: string, back: string, start?: number) => Promise<void>;
  export let task: "ask" | "feynman" | "revise" = "ask";

  const placeholders: Record<typeof task, string> = {
    ask: "输入课程问题，或引用具体时间点，例如：25:15 处为什么这样设计？",
    feynman: "用自己的话讲清「是什么 → 为什么 → 举一例」，或回答助教的追问…",
    revise: "说明修订要求，例如：补充关键对比表、压缩冗长段落…",
  };
  const modeRank: Record<Mode, number> = { text: 0, image: 1, video: 2, omni: 3 };
  $: support = mediaSupport(modelProvider);
  $: allows = (m: Mode) => modeAllowed(m, support);

  let mode: Mode = "text";
  let mediaStart = 0;
  let timeInput = "0:00";
  let input = "";
  let candidate = "";
  let busy = false;
  let socratic = false;
  let topicOffset = 0;
  let linkedIds: string[] = [];
  let threads: Record<"ask" | "feynman", ChatMessage[]> = { ask: [], feynman: [] };
  let reviseTab: "diff" | "preview" = "preview";
  let controller: AbortController | undefined;

  function selectExcerpt(
    tr: Transcript | undefined,
    query: string,
    focusSec: number | undefined,
    maxChars = 12000,
  ): string {
    if (!tr?.segments.length) return "暂无";
    const lines = tr.segments.map((s) => stamped(s.start, s.text));
    const full = lines.join("\n");
    if (full.length <= maxChars) return full;
    const tokens = [
      ...new Set([
        ...(query.toLowerCase().match(/[a-z0-9_]{2,}/g) || []),
        ...(query.match(/[\p{Script=Han}]{2,}/gu) || []).flatMap((w) =>
          Array.from({ length: Math.max(1, w.length - 1) }, (_, i) => w.slice(i, i + 2)),
        ),
      ]),
    ];
    const picked = new Set<number>();
    const addWin = (c: number, r: number) => {
      for (let i = Math.max(0, c - r); i <= Math.min(lines.length - 1, c + r); i++) picked.add(i);
    };
    const scores = tr.segments
      .map((s, idx) => ({
        idx,
        score:
          tokens.reduce((acc, t) => acc + (s.text.toLowerCase().includes(t) ? 3 : 0), 0) +
          (focusSec !== undefined && s.start !== undefined
            ? Math.max(0, 6 - Math.abs(s.start - focusSec) / 25)
            : 0),
      }))
      .sort((a, b) => b.score - a.score);
    for (const hit of scores.slice(0, 8)) if (hit.score > 0) addWin(hit.idx, 6);
    addWin(0, 12);
    addWin(Math.floor(lines.length / 2), 10);
    addWin(Math.max(0, lines.length - 12), 10);
    let out = "";
    let prev = -1;
    for (const idx of [...picked].sort((a, b) => a - b)) {
      const line = `${prev >= 0 && idx > prev + 1 ? "...\n" : ""}${lines[idx]}\n`;
      if (out.length + line.length > maxChars) break;
      out += line;
      prev = idx;
    }
    return out.trim() || full.slice(0, maxChars);
  }

  function topicState(topic: string, msgs: ChatMessage[]): "mastered" | "practiced" | "" {
    const key = topic.replace(/^\d+[.\s]+/, "").slice(0, 6);
    let st: "mastered" | "practiced" | "" = "";
    let active = false;
    for (const m of msgs) {
      if (m.role === "user") {
        if (m.text.includes(key)) {
          active = true;
          st ||= "practiced";
        } else if (/^关于「/.test(m.text)) active = false;
      } else if (active && /掌握判定[\s*：:]*已掌握/.test(m.text)) return "mastered";
    }
    return st;
  }
  $: maxMediaStart = Math.max(0, Math.floor(episode.duration - 30));
  $: reviseBlocked = task === "revise" && !note?.markdown.trim();
  $: currentMsgs = task === "revise" ? [] : threads[task];
  $: allFeynmanPool = headings.filter((h) => !/学习目标|知识主线|易混.*速查/.test(h));
  $: feynmanTopics =
    allFeynmanPool.length <= 4
      ? allFeynmanPool.length
        ? allFeynmanPool
        : [episode.title]
      : Array.from(
          { length: 4 },
          (_, i) =>
            allFeynmanPool[
              (Math.floor((i * allFeynmanPool.length) / 4) + topicOffset) % allFeynmanPool.length
            ]!,
        );
  $: masteredTopics = feynmanTopics.filter(
    (t) => topicState(t, threads.feynman) === "mastered",
  ).length;
  $: practicedTopics = feynmanTopics.filter(
    (t) => topicState(t, threads.feynman) === "practiced",
  ).length;
  $: askStarters = [
    ...(allFeynmanPool[0]
      ? [`讲清「${allFeynmanPool[0].replace(/^\d+[.\s]+/, "")}」的核心原理与常见误区`]
      : []),
    ...(allFeynmanPool[1]
      ? [`结合实例说明「${allFeynmanPool[1].replace(/^\d+[.\s]+/, "")}」如何应用？`]
      : []),
    "本讲最容易混淆的概念和关键边界有哪些？",
  ].slice(0, 3);
  $: usableMode = (["omni", "video", "image", "text"] as Mode[]).find(
    (m) => modeRank[m] <= modeRank[modelMode] && allows(m),
  )!;
  $: if (modeRank[mode] > modeRank[usableMode]) mode = usableMode;
  $: diffLines = candidate && note?.markdown ? lineDiff(note.markdown, candidate) : [];
  $: if (draft) void consumeDraft(draft);

  onMount(async () => {
    const [askRow, feynmanRow] = await db.chats.bulkGet([
      `${episode.id}:ask`,
      `${episode.id}:feynman`,
    ]);
    // 合并而非覆盖：挂载期间可能已有新消息（如复习页「问助教」自动发送），直接赋值会丢掉它们
    threads = {
      ask: [...(askRow?.messages || []), ...threads.ask],
      feynman: [...(feynmanRow?.messages || []), ...threads.feynman],
    };
  });

  // prettier-ignore
  $: materials = [note?.markdown.trim() && `笔记（${noteKindLabel}）`, transcript?.segments.length && "文字稿"];
  $: materialText =
    materials.filter(Boolean).join("＋") || "暂无笔记与文字稿，建议先到课程页准备素材";

  async function consumeDraft(d: NonNullable<Draft>) {
    task = d.task;
    input = d.text;
    draft = null;
    await tick();
    if (d.auto && !busy) void submit();
    else document.querySelector<HTMLTextAreaElement>("#assistant-input")?.focus();
  }

  const saveThread = (t: "ask" | "feynman") =>
    void db.chats.put({
      id: `${episode.id}:${t}`,
      episodeId: episode.id,
      task: t,
      messages: threads[t],
      updatedAt: Date.now(),
    });
  const setMediaTime = (seconds: number) => {
    mediaStart = Math.max(0, Math.min(maxMediaStart, Math.floor(seconds)));
    timeInput = clock(mediaStart);
  };
  const applyTimeInput = () => {
    const sec = parseClock(timeInput);
    if (sec === undefined) timeInput = clock(mediaStart);
    else setMediaTime(sec);
  };
  async function syncPlayback() {
    const sec = await onSyncTime();
    if (sec === undefined) onNotify("未找到正在播放当前分集的 B 站标签页。");
    else setMediaTime(sec);
  }

  function lineDiff(before: string, after: string): DiffLine[] {
    const a = before.split("\n").slice(0, 260);
    const b = after.split("\n").slice(0, 260);
    const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        dp[i]![j] =
          a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    const out: DiffLine[] = [];
    for (let i = 0, j = 0; i < a.length || j < b.length;) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        out.push({ kind: "ctx", text: `  ${a[i++]}` });
        j++;
      } else if (i < a.length && (j >= b.length || dp[i + 1]![j]! >= dp[i]![j + 1]!))
        out.push({ kind: "del", text: `- ${a[i++]}` });
      else out.push({ kind: "add", text: `+ ${b[j++]}` });
    }
    return out;
  }

  async function submit() {
    const promptText = input.trim();
    const activeTask = task;
    const activeMode = activeTask === "feynman" ? "text" : mode;
    if (!promptText || reviseBlocked) return;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    busy = true;
    input = "";
    if (activeTask === "revise") {
      candidate = "";
      reviseTab = "preview";
    }
    const prior = activeTask === "revise" ? [] : threads[activeTask].slice(-10);
    if (activeTask !== "revise") {
      threads = {
        ...threads,
        [activeTask]: [
          ...threads[activeTask],
          { role: "user", text: promptText },
          { role: "assistant", text: "" },
        ],
      };
    }
    try {
      const config = await getModelConfig();
      const stamp = promptText.match(/\d+:\d{2}(?::\d{2})?/)?.[0];
      const focusSec = activeMode !== "text" ? mediaStart : stamp ? parseClock(stamp) : undefined;
      const excerpt = selectExcerpt(transcript, promptText, focusSec);
      const crossCtx =
        activeTask === "ask" && linkedIds.length
          ? `\n跨讲参考：\n${siblingNotes
              .filter((n) => linkedIds.includes(n.episodeId))
              .map((n) => `[${n.label}]\n${n.markdown.slice(0, 1800)}`)
              .join("\n\n")}`
          : "";
      const noteText =
        (activeTask === "revise" ? note?.markdown : note?.markdown.slice(0, 12000)) || "暂无";
      const source = `笔记（${noteKindLabel}）：\n${noteText}${crossCtx}\n文字稿参考：\n${excerpt}`;
      const instruction =
        activeTask === "ask"
          ? socratic
            ? "采用苏格拉底启发式教学：肯定已理解部分，指出 1 个卡点并给线索（引 [分:秒]），不要直接给完整结论，最后反问 1 步引导自己推导。"
            : "根据当前课程素材回答问题，引用时间点使用 [分:秒]。缺少依据时直接说明。"
          : activeTask === "feynman"
            ? "学生正用费曼技巧闭卷复述。严格按以下小节点评：\n### 准确之处\n### 概念误区\n### 遗漏要点\n### 追问检验\n提出 1 个深化追问；末尾输出 **掌握判定**：已掌握 或 需补充再述。"
            : "根据修订要求修改【原笔记】。保留正确内容和有依据的时间点；严禁输出任何标签、说明文字或【参考文字稿】原文，直接输出完整修订后的纯笔记 Markdown。";
      let lastContent: Content = promptText;
      if (activeMode !== "text") {
        const start = Math.min(mediaStart, maxMediaStart);
        const end = Math.min(episode.duration, start + 30);
        const desc = `${promptText}\n（请结合 ${clock(start)}–${clock(end)} 的素材。）`;
        if (activeMode === "image") {
          const urls = await keyframes(episode, [start + 5, start + 15, start + 25]);
          lastContent = [
            { type: "text", text: desc },
            ...urls.map((url) => ({ type: "image" as const, url })),
          ];
        } else {
          const videoUrl = await mediaClip(episode, start, end, activeMode === "omni");
          lastContent = [
            { type: "text", text: desc },
            { type: "video", url: videoUrl, fps: 1 },
          ];
        }
      }
      const prepend = (p: string, c: Content): Content =>
        typeof c === "string" ? `${p}${c}` : [{ type: "text", text: p }, ...c];
      const payload: Content | ChatTurn[] =
        activeTask === "revise"
          ? prepend(
              `任务：${instruction}\n\n【原笔记】\n${note?.markdown || ""}\n\n【参考文字稿（仅供核对事实，禁止输出）】\n${excerpt.slice(0, 6000)}\n\n【修订要求】：`,
              lastContent,
            )
          : [
              ...prior.map((m, i) => ({
                role: m.role,
                content: i === 0 ? `${source}\n要求：${instruction}\n用户输入：${m.text}` : m.text,
              })),
              {
                role: "user",
                content: prepend(
                  `${prior.length === 0 ? `${source}\n` : ""}要求：${instruction}\n用户输入：`,
                  lastContent,
                ),
              },
            ];
      const sysPrompt = `${instruction}不要编造来源。${activeMode === "omni" ? "以视频中的画面和声音为依据；文字稿可能为空。" : ""}`;
      const setLast = (text: string) => {
        if (activeTask === "revise") {
          candidate = text;
          return;
        }
        threads = {
          ...threads,
          [activeTask]: threads[activeTask].map((m, i, a) =>
            i === a.length - 1 ? { ...m, text } : m,
          ),
        };
      };
      const result = await chat(config, sysPrompt, payload, signal, setLast);
      setLast(result);
      if (activeTask !== "revise") saveThread(activeTask);
      else reviseTab = "diff";
    } catch (cause) {
      if (activeTask !== "revise") {
        const list = threads[activeTask];
        if (!list.at(-1)?.text) {
          threads = { ...threads, [activeTask]: list.slice(0, -2) };
          input = promptText;
        } else {
          saveThread(activeTask);
        }
      }
      onNotify(
        signal.aborted ? "已停止回答。" : cause instanceof Error ? cause.message : String(cause),
      );
    } finally {
      busy = false;
    }
  }

  function draftCardFromMsg(idx: number) {
    const rawQ = currentMsgs[idx - 1]?.text || episode.title;
    const front = rawQ
      .replace(/^关于「([^」]+)」，我的理解是：[\s\S]*/, "请解释：$1")
      .replace(/^关于笔记中的这段内容：\s*>[^\n]*\n+/, "")
      .slice(0, 80)
      .trim();
    const rawA = currentMsgs[idx]?.text || "";
    const stamp = rawA.match(/\[(\d+:\d{2}(?::\d{2})?)\]/)?.[1];
    const back = rawA
      .replace(/^###\s*(?:准确之处|概念误区|遗漏要点|追问检验)\s*\n+/gm, "")
      .replace(/\*\*掌握判定\*\*[：:].+$/gm, "")
      .trim()
      .slice(0, 320);
    void onDraftCard(front || episode.title, back, stamp ? parseClock(stamp) : undefined);
  }

  async function apply() {
    if (!note || !candidate) return;
    try {
      await saveNote({ ...note, markdown: candidate }, note.revision);
      onNotify("修订已应用；旧版本已保存。");
      candidate = "";
      input = "";
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : String(cause));
    }
  }
</script>

<div class="assistant-page">
  <div class="seg-tabs" role="tablist" aria-label="助教模式">
    {#each [["ask", "答疑"], ["feynman", "费曼复述"], ["revise", "修订笔记"]] as const as [id, label]}
      <button
        type="button"
        role="tab"
        aria-selected={task === id}
        class:active={task === id}
        onclick={() => (task = id)}
      >
        {label}
      </button>
    {/each}
  </div>

  {#if task === "feynman"}
    <details class="panel feynman-bar" open={!currentMsgs.length}>
      <summary style="cursor:pointer;font-weight:500">
        <span>
          核心概念复述 · 已掌握 {masteredTopics}/{feynmanTopics.length}{practicedTopics
            ? ` · 已练 ${practicedTopics}`
            : ""}
        </span>
        <span class="hint"> · 按「是什么 → 为什么 → 举一例」闭卷讲述</span>
      </summary>
      <div class="open-tabs-bar toolbar" style="margin:10px 0 0">
        {#each feynmanTopics as topic}
          {@const st = topicState(topic, threads.feynman)}
          <button
            type="button"
            class="open-tab-chip"
            class:is-mastered={st === "mastered"}
            onclick={() => {
              input = `关于「${topic}」，我的理解是：`;
              document.querySelector<HTMLTextAreaElement>("#assistant-input")?.focus();
            }}
          >
            {st === "mastered" ? "✓ " : st ? "◐ " : ""}{topic}
          </button>
        {/each}
        {#if allFeynmanPool.length > 4}
          <button
            type="button"
            class="ghost btn-sm"
            onclick={() => (topicOffset = (topicOffset + 1) % allFeynmanPool.length)}
          >
            换一批
          </button>
        {/if}
      </div>
    </details>
  {/if}

  {#if currentMsgs.length}
    <div class="chat-stream">
      {#each currentMsgs as msg, idx}
        <section class="chat-msg {msg.role}">
          <div class="chat-role"><span>{msg.role === "user" ? "我的输入" : "助教回复"}</span></div>
          {#if msg.role === "user"}
            <p style="margin:0;white-space:pre-wrap">{msg.text}</p>
          {:else if msg.text}
            <div class="preview" use:onTimeLink>{@html renderMarkdown(msg.text)}</div>
          {:else}
            <p class="hint" style="margin:0">正在思考并流式输出…</p>
          {/if}
          {#if msg.role === "assistant" && msg.text && !(busy && idx === currentMsgs.length - 1)}
            <div class="toolbar" style="margin-top:8px">
              <button
                type="button"
                class="ghost btn-sm muted"
                onclick={() =>
                  navigator.clipboard.writeText(msg.text).then(() => onNotify("已复制回复。"))}
              >
                {@html icon("copy", 13)} 复制
              </button>
              <button
                type="button"
                class="ghost btn-sm muted"
                onclick={() => onSaveAnnotation(msg.text)}
              >
                {@html icon("comment", 13)} 存入批注
              </button>
              <button
                type="button"
                class="ghost btn-sm muted"
                onclick={() => draftCardFromMsg(idx)}
              >
                {@html icon("spark", 13)} 转为闪卡
              </button>
            </div>
          {/if}
        </section>
      {/each}
    </div>
  {/if}

  <div class="panel fields">
    {#if task === "revise"}
      <p class="hint" style="margin:0">
        当前修订目标：<strong>{noteKindLabel}</strong>{reviseBlocked
          ? "（暂无正文，请先在「笔记」页生成或手动创建）"
          : ""}
      </p>
    {/if}
    {#if task === "ask" && !currentMsgs.length && askStarters.length}
      <div class="toolbar">
        <span class="hint">快捷提问：</span>
        {#each askStarters as q}
          <button
            type="button"
            class="open-tab-chip"
            onclick={() => {
              input = q;
              document.querySelector<HTMLTextAreaElement>("#assistant-input")?.focus();
            }}
          >
            {q}
          </button>
        {/each}
      </div>
    {/if}
    {#if task === "ask" && siblingNotes.length}
      <details class="nested-details">
        <summary style="cursor:pointer;font-size:13px;font-weight:500">
          关联同课其他讲（已选 {linkedIds.length} 讲）
        </summary>
        <div class="toolbar" style="margin-top:8px">
          {#each siblingNotes as sib}
            <label class="check" for={`assistant-sib-${sib.episodeId}`} style="font-size:12.5px">
              <input
                id={`assistant-sib-${sib.episodeId}`}
                name="assistant-sib"
                type="checkbox"
                checked={linkedIds.includes(sib.episodeId)}
                onchange={() =>
                  (linkedIds = linkedIds.includes(sib.episodeId)
                    ? linkedIds.filter((id) => id !== sib.episodeId)
                    : [...linkedIds, sib.episodeId])}
              />
              {sib.label}
            </label>
          {/each}
        </div>
      </details>
    {/if}
    <form
      id="assistant-form"
      class="fields"
      onsubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label for="assistant-input">
        {task === "ask" ? "你的问题" : task === "feynman" ? "用自己的话解释或回答追问" : "修订要求"}
        <textarea
          id="assistant-input"
          name="assistant-input"
          rows="4"
          bind:value={input}
          placeholder={placeholders[task]}
          disabled={reviseBlocked}></textarea>
      </label>
      {#if task !== "feynman"}
        <div class="toolbar">
          <span class="hint">
            素材：{materialText}
          </span>
          <select
            id="assistant-mode"
            name="assistant-mode"
            aria-label="回答素材模式"
            bind:value={mode}
            style="width:auto;min-height:var(--h-sm)"
          >
            {#each [["text", "文字稿"], ["image", "文字稿＋关键帧"], ["video", "文字稿＋无声视频"], ["omni", "原始音视频"]] as const as [v, l]}
              <option value={v} disabled={modeRank[v] > modeRank[modelMode] || !allows(v)}>
                {l}{modeRank[v] > modeRank[modelMode]
                  ? "（需更高模型能力）"
                  : allows(v)
                    ? ""
                    : v === "image"
                      ? "（当前模型未确认支持图片）"
                      : "（当前地址不支持视频）"}
              </option>
            {/each}
          </select>
          {#if mode !== "text"}
            <input
              id="assistant-time"
              name="assistant-time"
              aria-label="媒体起点"
              bind:value={timeInput}
              onblur={applyTimeInput}
              onchange={applyTimeInput}
              placeholder="mm:ss"
              style="width:76px;min-height:var(--h-sm)"
            />
            <button type="button" class="secondary btn-sm" onclick={syncPlayback}>
              {@html icon("play", 13)} 同步时间
            </button>
            <span class="hint">30秒片段 / {clock(episode.duration)}</span>
          {/if}
          {#if task === "ask"}
            <label class="check hint" for="assistant-socratic" style="font-size:12.5px">
              <input
                id="assistant-socratic"
                name="assistant-socratic"
                type="checkbox"
                bind:checked={socratic}
              />
              启发引导（苏格拉底）
            </label>
          {/if}
        </div>
        {#if mode !== "text"}
          <input
            id="assistant-media-range"
            name="assistant-media-range"
            aria-label="媒体起点滑块"
            type="range"
            min="0"
            max={maxMediaStart}
            step="10"
            value={mediaStart}
            oninput={(e) => setMediaTime(Number(e.currentTarget.value))}
          />
        {/if}
      {/if}
      <div class="actions">
        <span class="spacer">Ctrl / Cmd + Enter 发送</span>
        {#if currentMsgs.length}
          <button
            type="button"
            class="ghost muted btn-sm"
            onclick={() => {
              if (task !== "revise") {
                threads = { ...threads, [task]: [] };
                saveThread(task);
              }
            }}
          >
            清空对话
          </button>
        {/if}
        {#if busy}
          <button type="button" class="secondary" onclick={() => controller?.abort()}>停止</button>
        {/if}
        <button class="primary" disabled={busy || !input.trim() || reviseBlocked}>
          {busy ? "生成中…" : currentMsgs.length ? "继续发送" : "提交"}
        </button>
      </div>
    </form>
  </div>

  {#if candidate}
    <section class="panel fields">
      <div class="toolbar" style="justify-content:space-between">
        <h2>修订结果</h2>
        <div class="seg-tabs">
          <button
            type="button"
            class:active={reviseTab === "diff"}
            onclick={() => (reviseTab = "diff")}
          >
            变更对比
          </button>
          <button
            type="button"
            class:active={reviseTab === "preview"}
            onclick={() => (reviseTab = "preview")}
          >
            渲染预览
          </button>
        </div>
      </div>
      {#if reviseTab === "diff"}
        <div class="diff-box" aria-label="Markdown 变更对比">
          {#each diffLines as line}
            <span class="diff-{line.kind}">{line.text}</span>
          {/each}
        </div>
      {:else}
        <div class="preview" use:onTimeLink>{@html renderMarkdown(candidate)}</div>
      {/if}
      <div class="actions">
        <button type="button" class="secondary" onclick={() => (candidate = "")}>放弃</button>
        <button type="button" class="primary" disabled={!note || busy} onclick={apply}>
          应用到笔记
        </button>
      </div>
    </section>
  {/if}
</div>
