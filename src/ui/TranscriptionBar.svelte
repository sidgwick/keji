<script lang="ts">
  import { icon } from "./icons";
  import { langName } from "../lib/subtitles";
  import type { Job } from "../lib/types";
  export let job: Job;
  export let dismissed: boolean;
  export let onStop: (job: Job) => void;
  export let onRetry: (job: Job) => void;
  export let onDismiss: () => void;
  const localize = (s: string) =>
    s.replace(/检测语言[：:]\s*([A-Za-z]+)/g, (_, l) => `检测语言：${langName(l)}`);
  $: running = job.state === "running" || job.state === "queued";
  $: stopping = job.phase === "正在停止";
  $: outcome = job.state === "done" ? "done" : job.state === "cancelled" ? "cancelled" : "error";
  $: retry = ["partial", "failed", "interrupted"].includes(job.state);
  $: summary = localize(
    job.state === "done"
      ? job.stage.replace(/^已识别\s*[\d,]+\s*个片段\s*·\s*[\d,]+\s*字[，,]?\s*/, "") ||
          "已更新至文字稿"
      : job.stage,
  );
</script>

{#if running}
  <div class="asr-live" role="status">
    <div class="asr-live-top">
      <div class="asr-live-copy">
        <span class="asr-spinner" aria-hidden="true"></span>
        <strong>{job.phase || "正在转写音频"}</strong>
        <span>{job.stage}</span>
      </div>
      <div class="toolbar">
        {#if job.percent !== undefined}<span class="hint">{job.percent}%</span>{/if}
        <button class="danger-btn btn-sm" disabled={stopping} onclick={() => onStop(job)}>
          {stopping ? "正在停止…" : "停止转写"}
        </button>
      </div>
    </div>
    <div class="asr-track" aria-hidden="true">
      {#if job.percent === undefined}<span class="is-indeterminate"></span>
      {:else}<span style:width={`${job.percent}%`}></span>{/if}
    </div>
  </div>
{:else if !dismissed && job.phase}
  <div class="asr-outcome" data-outcome={outcome} role="status">
    <div class="toolbar">
      <strong>{job.phase}</strong><span>{summary}</span>
      {#if retry}<button class="ghost btn-sm" onclick={() => onRetry(job)}>
          重试未完成部分
        </button>{/if}
    </div>
    <button class="icon-btn" aria-label="关闭提示" title="关闭提示" onclick={onDismiss}>
      {@html icon("close", 14)}
    </button>
  </div>
{/if}
