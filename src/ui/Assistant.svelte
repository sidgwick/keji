<script lang="ts">
  import { onMount } from "svelte";
  import { icon } from "./icons";
  import { chat, type ChatTurn, type Content } from "../lib/model";
  import { getModelConfig } from "../lib/settings";
  import { saveNote } from "../lib/db";
  import { keyframes, mediaClip } from "../lib/media";
  import { clock } from "../lib/subtitles";
  import type { Episode, Mode, Note, Transcript } from "../lib/types";

  type Msg = { role: "user" | "assistant"; text: string };
  type DiffLine = { kind: "ctx" | "add" | "del"; text: string };

  export let note: Note | undefined;
  export let transcript: Transcript | undefined;
  export let episode: Episode;
  export let modelMode: Mode = "text";
  export let renderMarkdown: (text: string) => string;
  export let onNotify: (text: string) => void;
  export let onTimeLink: (node: HTMLElement) => { destroy: () => void };
  export let onSyncTime: () => Promise<number | undefined>;
  export let task: "ask" | "feynman" | "revise" = "ask";

  const modeLabels: Record<Mode, string> = { text: "仅文本", image: "图文多模态", video: "视频画面", omni: "音视频全模态" };
  const placeholders: Record<typeof task, string> = {
    ask: "输入课程相关问题，例如：这段代码为什么需要这样配置？",
    feynman: "用自己的话复述本节核心内容，AI 会指出准确与遗漏之处并追问检验…",
    revise: "说明修订要求，例如：补充关键步骤对比表、精简重复表述…",
  };
  const modeRank: Record<Mode, number> = { text: 0, image: 1, video: 2, omni: 3 };

  let mode: Mode = modelMode;
  let mediaStart = 0;
  let timeInput = "0:00";
  let input = "", candidate = "";
  let threads: Record<"ask" | "feynman", Msg[]> = { ask: [], feynman: [] };
  let reviseTab: "diff" | "preview" = "diff";
  let busy = false;
  let controller: AbortController | undefined;

  $: storageKey = `keji-note:chat:${episode.id}`;
  $: maxMediaStart = Math.max(0, Math.floor(episode.duration - 30));
  $: modeMismatch = modeRank[mode] > modeRank[modelMode];
  $: reviseBlocked = task === "revise" && !note?.markdown.trim();
  $: currentMsgs = task === "revise" ? [] : threads[task];
  $: diffLines = candidate && note?.markdown ? lineDiff(note.markdown, candidate) : [];

  onMount(() => {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(storageKey) || "null") as Partial<typeof threads> | null;
      if (parsed) threads = { ask: parsed.ask || [], feynman: parsed.feynman || [] };
    } catch {}
  });

  const saveThreads = () => { try { sessionStorage.setItem(storageKey, JSON.stringify(threads)); } catch {} };

  function setMediaTime(seconds: number) {
    mediaStart = Math.max(0, Math.min(maxMediaStart, Math.floor(seconds)));
    timeInput = clock(mediaStart);
  }

  function applyTimeInput() {
    const parts = timeInput.trim().split(":").map(Number);
    if (parts.some((n) => !Number.isFinite(n) || n < 0) || parts.length > 3) timeInput = clock(mediaStart);
    else setMediaTime(parts.reduce((acc, n) => acc * 60 + n, 0));
  }

  async function syncPlayback() {
    const sec = await onSyncTime();
    if (sec === undefined) onNotify("未找到正在播放当前分集的 B 站标签页。");
    else setMediaTime(sec);
  }

  function lineDiff(before: string, after: string): DiffLine[] {
    const a = before.split("\n").slice(0, 260), b = after.split("\n").slice(0, 260);
    const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        dp[i]![j] = a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    const out: DiffLine[] = [];
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { out.push({ kind: "ctx", text: `  ${a[i++]}` }); j++; }
      else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ kind: "del", text: `- ${a[i++]}` });
      else out.push({ kind: "add", text: `+ ${b[j++]}` });
    }
    while (i < a.length) out.push({ kind: "del", text: `- ${a[i++]}` });
    while (j < b.length) out.push({ kind: "add", text: `+ ${b[j++]}` });
    return out;
  }

  async function submit() {
    const promptText = input.trim();
    if (!promptText || reviseBlocked) return;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    busy = true;
    if (task === "revise") candidate = "";
    try {
      const config = await getModelConfig();
      const source = `笔记：\n${note?.markdown || "暂无"}\n文字稿：\n${transcript?.segments.map((i) => i.text).join("\n").slice(0, 14000) || "暂无"}`;
      const instruction = task === "ask"
        ? "根据当前课程素材回答问题。缺少依据时直接说明。"
        : task === "feynman"
          ? "学生会复述所学内容。指出准确之处、误解和应补充的关键点，并提出一个检验理解的问题；若学生回答你的追问，请继续点评并深化。"
          : "根据用户要求修订笔记。保留正确内容和有依据的时间点。只输出修订后的 Markdown。";

      let lastContent: Content = promptText;
      if (mode !== "text") {
        const start = Math.min(mediaStart, maxMediaStart), end = Math.min(episode.duration, start + 30);
        const desc = `${promptText}\n（请结合 ${clock(start)}–${clock(end)} 的素材。）`;
        lastContent = mode === "image"
          ? [{ type: "text", text: desc }, ...(await keyframes(episode, [start + 5, start + 15, start + 25])).map((url) => ({ type: "image_url" as const, image_url: { url } }))]
          : [{ type: "text", text: desc }, { type: "video_url", video_url: { url: await mediaClip(episode, start, end, mode === "omni"), fps: 1 } }];
      }

      const withSource = (c: Content): Content => typeof c === "string" ? `${source}\n用户输入：${c}` : [{ type: "text", text: `${source}\n用户输入：` }, ...c];
      let payload: Content | ChatTurn[] = withSource(lastContent);
      if (task !== "revise") {
        const prior = threads[task].slice(-10);
        payload = [
          ...prior.map((m, idx) => ({ role: m.role, content: idx === 0 ? `${source}\n用户输入：${m.text}` : m.text })),
          { role: "user", content: prior.length === 0 ? withSource(lastContent) : lastContent },
        ];
      }

      const result = await chat(
        config,
        `${instruction}不要编造来源。${mode === "omni" ? "以视频中的画面和声音为依据；文字稿可能为空。" : ""}`,
        payload,
        signal,
      );
      if (task === "revise") { candidate = result; reviseTab = "diff"; }
      else {
        threads = { ...threads, [task]: [...threads[task], { role: "user", text: promptText }, { role: "assistant", text: result }] };
        saveThreads();
        input = "";
      }
    } catch (cause) { onNotify(signal.aborted ? "已停止回答。" : cause instanceof Error ? cause.message : String(cause)); }
    finally { busy = false; }
  }

  async function apply() {
    if (!note || !candidate) return;
    try {
      await saveNote({ ...note, markdown: candidate }, note.revision);
      onNotify("修订已应用；旧版本已保存。");
      candidate = "";
      input = "";
    } catch (cause) { onNotify(cause instanceof Error ? cause.message : String(cause)); }
  }
</script>

<div class="assistant-page">
  <div class="seg-tabs" role="tablist" aria-label="助教模式">
    <button class:active={task === "ask"} onclick={() => (task = "ask")}>答疑</button>
    <button class:active={task === "feynman"} onclick={() => (task = "feynman")}>费曼复述</button>
    <button class:active={task === "revise"} onclick={() => (task = "revise")}>修订笔记</button>
  </div>

  <div class="panel fields">
    <label for="assistant-mode">
      回答素材模式
      <select id="assistant-mode" name="assistant-mode" bind:value={mode}>
        <option value="text">文字稿</option><option value="image">文字稿＋关键帧</option>
        <option value="video">文字稿＋无声视频</option><option value="omni">原始音视频（可无文字稿）</option>
      </select>
      {#if modeMismatch}<small class="danger">提示：当前设置中的模型能力为「{modeLabels[modelMode]}」，可能不支持此素材模式。</small>{/if}
    </label>
    {#if mode !== "text"}
      <div class="fields">
        <div class="toolbar">
          <label for="assistant-time" style="flex:1 1 180px">
            媒体起点（截取 30 秒，总长 {clock(episode.duration)}）
            <input id="assistant-time" name="assistant-time" bind:value={timeInput} onblur={applyTimeInput} onchange={applyTimeInput} placeholder="mm:ss" />
          </label>
          <button type="button" class="secondary" style="align-self:end" onclick={syncPlayback}>{@html icon("play", 13)} 同步播放时间</button>
        </div>
        <input aria-label="媒体起点滑块" type="range" min="0" max={maxMediaStart} step="10" value={mediaStart} oninput={(e) => setMediaTime(Number(e.currentTarget.value))} />
      </div>
    {/if}
  </div>

  {#if currentMsgs.length}
    <div class="chat-stream">
      {#each currentMsgs as msg}
        <section class="chat-msg {msg.role}">
          <div class="chat-role"><span>{msg.role === "user" ? "我的输入" : "助教回复"}</span></div>
          {#if msg.role === "user"}<p style="margin:0;white-space:pre-wrap">{msg.text}</p>
          {:else}<div class="preview" use:onTimeLink>{@html renderMarkdown(msg.text)}</div>{/if}
        </section>
      {/each}
    </div>
  {/if}

  <div class="panel fields">
    {#if reviseBlocked}<p class="hint" style="margin:0">当前选中的笔记形式还没有正文内容，请先在「笔记」页生成或手动创建后再修订。</p>{/if}
    <form id="assistant-form" class="fields" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
      <label for="assistant-input">
        {task === "ask" ? "你的问题" : task === "feynman" ? "用自己的话解释或回答追问" : "修订要求"}
        <textarea id="assistant-input" name="assistant-input" rows="4" bind:value={input} placeholder={placeholders[task]} disabled={reviseBlocked}></textarea>
      </label>
      <div class="actions">
        <span class="spacer">Ctrl / Cmd + Enter 发送</span>
        {#if currentMsgs.length}<button type="button" class="ghost muted btn-sm" onclick={() => { if (task !== "revise") { threads = { ...threads, [task]: [] }; saveThreads(); } }}>清空对话</button>{/if}
        {#if busy}<button type="button" class="secondary" onclick={() => controller?.abort()}>停止</button>{/if}
        <button class="primary" disabled={busy || !input.trim() || reviseBlocked}>{busy ? "处理中…" : currentMsgs.length ? "继续发送" : "提交"}</button>
      </div>
    </form>
  </div>

  {#if candidate}
    <section class="panel fields">
      <div class="toolbar" style="justify-content:space-between">
        <h2>修订结果</h2>
        <div class="seg-tabs">
          <button type="button" class:active={reviseTab === "diff"} onclick={() => (reviseTab = "diff")}>变更对比</button>
          <button type="button" class:active={reviseTab === "preview"} onclick={() => (reviseTab = "preview")}>渲染预览</button>
        </div>
      </div>
      {#if reviseTab === "diff"}
        <div class="diff-box" aria-label="Markdown 变更对比">{#each diffLines as line}<span class="diff-{line.kind}">{line.text}</span>{/each}</div>
      {:else}<div class="preview" use:onTimeLink>{@html renderMarkdown(candidate)}</div>{/if}
      <div class="actions">
        <button type="button" class="secondary" onclick={() => (candidate = "")}>放弃</button>
        <button type="button" class="primary" disabled={!note} onclick={apply}>应用到笔记</button>
      </div>
    </section>
  {/if}
</div>
