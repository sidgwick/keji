<script lang="ts">
  import { icon } from "./icons";
  import TranscriptionBar from "./TranscriptionBar.svelte";
  import { clock, parseSubtitle } from "../lib/subtitles";
  import { type Job, type Segment, type Transcript, isBusy } from "../lib/types";

  export let transcript: Transcript | undefined;
  export let asrJob: Job | undefined;
  export let asrDismissed = "";
  export let draftSegments: Segment[];
  export let sourceText = "";
  export let bulkEstimated = false;
  export let reviewCount = 0;
  export let subtitleLanguages: { id: string; name: string }[];
  export let resolvedLanguage = "";
  export let sourceLabels: Record<Transcript["source"], string>;
  export let followVideo = false;
  export let activeCueIdx = -1;
  export let busy = false;
  export let draftDirty = false;
  export let editorOpen = false;
  export let cueText = "";
  export let subtitleLanguage = "";
  export let clampMenu: (node: HTMLDetailsElement) => { destroy: () => void };
  export let onImportText: (file?: File) => void;
  export let onFetchSubtitle: (lang?: string) => void;
  export let onStartAsr: () => void;
  export let onCancelJob: (job: Job) => void;
  export let onRetryJob: (job: Job) => void;
  export let onDismissAsr: (key: string) => void;
  export let onDownloadText: () => void;
  export let onExportCues: (format: "srt" | "vtt") => void;
  export let onToggleEditor: () => void;
  export let onSaveCueDraft: () => void;
  export let onConfirmAllEstimated: () => void;
  export let onToggleFollow: () => void;
  export let onJumpAt: (sec: number) => void;
  export let onCommitCueEdit: (idx: number, text: string | null, clearReview?: boolean) => void;
  export let onAskCue: (seg: Segment) => void;
  export let onDraftCardFromCue: (seg: Segment) => void;
  export let onError: (msg: string) => void;

  let cueSearch = "";
  let cueReviewOnly = false;
  let editingCueIndex = -1;
  let editingCueValue = "";
  let cueTextArea: HTMLTextAreaElement;

  const focusOnMount = (node: HTMLInputElement) => {
    node.focus();
    node.select();
    return {};
  };

  $: visibleCues = draftSegments
    .map((seg, idx) => ({ seg, idx }))
    .filter(({ seg }) => {
      const needReview = !!seg.review && (!bulkEstimated || !seg.review.includes("估算"));
      const matchesSearch =
        !cueSearch.trim() || seg.text.toLowerCase().includes(cueSearch.trim().toLowerCase());
      return (!cueReviewOnly || needReview) && matchesSearch;
    });

  const pickFile = () => document.querySelector<HTMLInputElement>("#transcript-file")?.click();

  function replayCueText() {
    try {
      const matched = cueText.slice(0, cueTextArea.selectionStart).match(/-->/g)?.length || 1;
      const cue = parseSubtitle(cueText)[Math.max(0, matched - 1)];
      if (cue?.start !== undefined) onJumpAt(cue.start);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  function finishCueEdit(idx: number, fallbackText: string) {
    const nextText = editingCueValue.trim() || fallbackText;
    editingCueIndex = -1;
    onCommitCueEdit(idx, nextText, false);
  }
</script>

<input
  id="transcript-file"
  name="transcript-file"
  class="transcript-file"
  type="file"
  accept=".txt,.srt,.vtt,text/plain"
  style="display:none"
  onchange={(e) => {
    onImportText(e.currentTarget.files?.[0]);
    e.currentTarget.value = "";
  }}
/>

<section class="transcript-card">
  <div class="transcript-head">
    <div class="transcript-head-title">
      <span class="dot" class:done={!!transcript} aria-hidden="true"></span>
      <strong>文字稿</strong>
      {#if transcript}
        <span class="hint">
          {sourceLabels[transcript.source]} · {transcript.segments.length} 条 · {sourceText.length.toLocaleString(
            "zh-CN",
          )} 字
        </span>
        {#if resolvedLanguage}<span class="transcript-lang">{resolvedLanguage}</span>{/if}
      {:else}
        <span class="hint">暂无文字稿</span>
      {/if}
    </div>
    <div class="toolbar">
      {#if subtitleLanguages.length}
        <select
          id="subtitle-lang"
          name="subtitle-lang"
          aria-label="字幕语言"
          bind:value={subtitleLanguage}
          onchange={() => onFetchSubtitle(subtitleLanguage)}
        >
          {#each subtitleLanguages as item}
            <option value={item.id}>{item.name}{item.id.startsWith("ai-") ? " · AI" : ""}</option>
          {/each}
        </select>
      {/if}
      <button
        class={transcript ? "secondary btn-sm" : "primary btn-sm"}
        disabled={busy || isBusy(asrJob?.state)}
        onclick={onStartAsr}
      >
        {transcript ? "重新转写" : "提取音轨并转写"}
      </button>
      <details class="menu" use:clampMenu>
        <summary class="secondary btn-sm">更多 {@html icon("chevron", 13)}</summary>
        <div class="menu-panel">
          <button disabled={busy} onclick={() => onFetchSubtitle()}>重新读取平台字幕</button>
          <button
            onclick={() => document.querySelector<HTMLInputElement>("#transcript-file")?.click()}
          >
            导入替换 (.txt/.srt/.vtt)
          </button>
          {#if transcript}
            <div class="menu-sep"></div>
            <button disabled={!sourceText} onclick={onDownloadText}>导出纯文本 (.txt)</button>
            <button
              disabled={draftDirty || bulkEstimated || reviewCount > 0}
              onclick={() => onExportCues("srt")}
            >
              导出字幕 (.srt)
            </button>
            <button
              disabled={draftDirty || bulkEstimated || reviewCount > 0}
              onclick={() => onExportCues("vtt")}
            >
              导出字幕 (.vtt)
            </button>
          {/if}
        </div>
      </details>
    </div>
  </div>

  {#if asrJob}
    <TranscriptionBar
      job={asrJob}
      dismissed={asrDismissed === `${asrJob.id}:${asrJob.updatedAt}`}
      onStop={onCancelJob}
      onRetry={onRetryJob}
      onDismiss={() => onDismissAsr(`${asrJob.id}:${asrJob.updatedAt}`)}
    />
  {/if}

  {#if !transcript && !editorOpen}
    <div class="transcript-empty">
      <strong>当前小节暂无字幕或文字稿</strong>
      <span class="hint">
        无需播放视频，可在后台自动提取音轨并转写，或手动粘贴／导入已有文字稿。
      </span>
      <div class="toolbar">
        <button class="primary" disabled={busy || isBusy(asrJob?.state)} onclick={onStartAsr}>
          提取音轨并转写
        </button>
        <details class="menu" use:clampMenu>
          <summary class="secondary">更多来源</summary>
          <div class="menu-panel">
            <button disabled={busy} onclick={onToggleEditor}>手动粘贴文字稿</button>
            <!-- prettier-ignore -->
            <button disabled={busy} onclick={pickFile}>导入文件（.srt/.vtt/文本）</button>
            <button disabled={busy} onclick={() => onFetchSubtitle()}>重新检测平台字幕</button>
          </div>
        </details>
      </div>
    </div>
  {:else if !transcript && editorOpen}
    <textarea
      id="paste-transcript"
      name="paste-transcript"
      class="srt-editor"
      rows="10"
      bind:value={cueText}
      placeholder="粘贴或输入课程文字稿（支持纯文本或 .srt/.vtt 格式）…"
      disabled={busy}></textarea>
    <div class="actions transcript-panel-actions">
      <button class="secondary btn-sm" type="button" onclick={() => (editorOpen = false)}>
        取消
      </button>
      <button class="primary btn-sm" disabled={busy || !cueText.trim()} onclick={onSaveCueDraft}>
        保存文字稿
      </button>
    </div>
  {:else if editorOpen}
    <textarea
      id="srt-transcript"
      name="srt-transcript"
      class="srt-editor"
      rows="18"
      bind:value={cueText}
      oninput={() => (draftDirty = true)}
      bind:this={cueTextArea}
      disabled={busy}></textarea>
    <div class="actions transcript-panel-actions">
      <span class="spacer">
        {reviewCount
          ? `有 ${reviewCount} 条异常时间轴待校对。`
          : "每段包含时间轴，修改后点击确认保存。"}
      </span>
      <button class="secondary btn-sm" disabled={busy} onclick={replayCueText}>
        回听光标所在字幕
      </button>
      <button class="secondary btn-sm" type="button" onclick={onToggleEditor}>收起</button>
      <button
        class="primary btn-sm"
        disabled={busy || (!draftDirty && !reviewCount && !bulkEstimated)}
        onclick={onSaveCueDraft}
      >
        确认校对并保存
      </button>
    </div>
  {:else}
    {#if bulkEstimated}
      <div class="asr-outcome" data-outcome="cancelled">
        <span>当前时间轴为分段估算，仅看笔记可忽略；导出 SRT/VTT 前请确认。</span>
        <button class="secondary btn-sm" disabled={busy} onclick={onConfirmAllEstimated}>
          全部确认无误
        </button>
      </div>
    {/if}
    <div class="cue-toolbar">
      <input
        id="cue-search"
        name="cue-search"
        aria-label="搜索文字稿"
        bind:value={cueSearch}
        placeholder="搜索文字稿关键词…"
      />
      <button class="secondary btn-sm" aria-pressed={followVideo} onclick={onToggleFollow}>
        跟随播放
      </button>
      {#if reviewCount}
        <button
          class="secondary btn-sm"
          aria-pressed={cueReviewOnly}
          onclick={() => (cueReviewOnly = !cueReviewOnly)}
        >
          仅看异常 ({reviewCount})
        </button>
      {/if}
      <button class="secondary btn-sm" onclick={onToggleEditor}>展开 SRT 校对</button>
    </div>
    <div class="cue-list">
      {#each visibleCues as { seg, idx } (idx)}
        {@const showRowWarn = seg.review && (!bulkEstimated || !seg.review.includes("估算"))}
        <div id={`cue-${idx}`} class="cue-row" class:active-cue={idx === activeCueIdx}>
          {#if seg.start !== undefined}
            <button
              class="cue-time"
              title="点击跳转到视频该时间点"
              onclick={() => onJumpAt(seg.start!)}
            >
              {clock(seg.start)}
            </button>
          {/if}
          <div class="cue-body">
            {#if editingCueIndex === idx}
              <input
                id="cue-edit-inline"
                name="cue-edit-inline"
                use:focusOnMount
                aria-label="编辑该句文字"
                bind:value={editingCueValue}
                onblur={() => finishCueEdit(idx, seg.text)}
                onkeydown={(e) => {
                  if (e.key === "Enter") finishCueEdit(idx, seg.text);
                  else if (e.key === "Escape") editingCueIndex = -1;
                }}
              />
            {:else}
              <button
                class="cue-text"
                title="点击编辑此句文字"
                onclick={() => {
                  editingCueIndex = idx;
                  editingCueValue = seg.text;
                }}
              >
                {seg.text}
              </button>
            {/if}
            {#if showRowWarn}
              <span class="cue-warn">
                {seg.review}
                <button
                  class="ghost btn-sm"
                  style="min-height:20px;padding:0 4px;font-size:11.5px"
                  onclick={() => onCommitCueEdit(idx, null, true)}
                >
                  确认无误
                </button>
              </span>
            {/if}
          </div>
          <div class="cue-ops">
            <button class="ghost btn-sm muted" title="向助教追问该句" onclick={() => onAskCue(seg)}>
              问助教
            </button>
            <button
              class="ghost btn-sm muted"
              title="将该句转为闪卡"
              onclick={() => onDraftCardFromCue(seg)}
            >
              制卡
            </button>
          </div>
        </div>
      {:else}
        <p class="hint" style="padding:16px">没有匹配的字幕条目。</p>
      {/each}
    </div>
    <div class="transcript-foot">
      <span>
        {draftDirty
          ? "正在保存修改…"
          : "点击左侧时间跳播；点击文字校对；悬停右侧可快捷问助教或制卡。"}
      </span>
    </div>
  {/if}
</section>
