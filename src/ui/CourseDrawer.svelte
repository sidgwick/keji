<script lang="ts">
  import { onMount } from "svelte";
  import { icon } from "./icons";
  import { missingEpisodes } from "../lib/batch";
  import { isEpisodeMastered, isNoteComplete } from "../lib/learn";
  import { clock } from "../lib/subtitles";
  import type { Episode, Job, Note, NoteKind, Quiz, StudyCard } from "../lib/types";

  export let episode: Episode;
  export let allNotes: Note[];
  export let allQuizzes: Quiz[];
  export let allEpisodes: Episode[];
  export let activeCards: StudyCard[];
  export let jobs: Job[];
  export let transcriptEpIds: Set<string>;
  export let selectedKind: NoteKind;
  export let customPrompt = "";
  export let labels: Record<NoteKind, string>;
  export let hasModel = false;
  export let omniMode = false;
  export let busy = false;
  export let drawerEl: HTMLElement | undefined = undefined;
  export let onClose: () => void;
  export let onSelectPage: (page: number) => void;
  export let onQueueMissingNotes: () => void;
  export let onQueueMissingAsr: () => void;

  let episodeSearch = "";

  const isBusyState = (s?: string) => s === "queued" || s === "running";

  $: courseOrg = new Set(
    allNotes
      .filter(
        (n) =>
          isNoteComplete(n) && allEpisodes.find((e) => e.id === n.episodeId)?.bvid === episode.bvid,
      )
      .map((n) => n.episodeId),
  ).size;
  $: courseMastered = episode.pages.filter((p) =>
    isEpisodeMastered(`${episode.bvid}:${p.cid}`, allNotes, allQuizzes),
  ).length;
  $: pendingEpisodes = missingEpisodes(episode, allNotes, jobs, selectedKind);
  $: readyNoteEpisodes = omniMode
    ? pendingEpisodes
    : pendingEpisodes.filter((p) => transcriptEpIds.has(p.id));
  $: missingAsrCount = episode.pages.filter(
    (p) => !transcriptEpIds.has(`${episode.bvid}:${p.cid}`),
  ).length;
  $: filteredPages = episode.pages.filter((p) =>
    `${p.page} ${p.title}`.toLowerCase().includes(episodeSearch.trim().toLowerCase()),
  );

  function episodeStatusLabel(epId: string): string {
    if (isEpisodeMastered(epId, allNotes, allQuizzes)) return " · 已掌握";
    const epNotes = allNotes.filter((n) => n.episodeId === epId);
    if (epNotes.some(isNoteComplete)) return " · 已整理";
    if (epNotes.some((n) => isBusyState(n.state))) return " · 生成中";
    return "";
  }

  function handlePageClick(page: number) {
    onClose();
    if (page !== episode.page) onSelectPage(page);
  }

  onMount(() => {
    drawerEl?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
  });
</script>

<div class="drawer-backdrop" aria-hidden="true" onclick={onClose}></div>
<aside bind:this={drawerEl} id="episode-list" class="course-drawer" aria-label="课程选集">
  <div class="course-drawer-header">
    <div class="course-drawer-top">
      <span class="hint">课程选集</span>
      <button class="icon-btn" aria-label="关闭课程选集" onclick={onClose}>
        {@html icon("close", 15)}
      </button>
    </div>
    <h2>{episode.courseTitle}</h2>
    <span class="hint">
      共 {episode.pages.length} 讲 · 已整理 {courseOrg} 讲 · 已掌握 {courseMastered} 讲
    </span>
    <div class="progress-bar" aria-hidden="true">
      <span style:width={`${Math.round((courseOrg / episode.pages.length) * 100)}%`}></span>
    </div>
    <div class="toolbar">
      <button
        class="secondary btn-sm"
        style="flex:1"
        title={!readyNoteEpisodes.length && pendingEpisodes.length
          ? "剩余讲次暂无文字稿，请先点击批量转写"
          : undefined}
        disabled={busy ||
          !readyNoteEpisodes.length ||
          !hasModel ||
          (selectedKind === "custom" && !customPrompt.trim())}
        onclick={onQueueMissingNotes}
      >
        批量生成{labels[selectedKind]}（{readyNoteEpisodes.length}）
      </button>
      {#if missingAsrCount}
        <button class="secondary btn-sm" disabled={busy} onclick={onQueueMissingAsr}>
          批量转写（{missingAsrCount}）
        </button>
      {/if}
    </div>
    <input
      id="episode-search"
      name="episode-search"
      aria-label="搜索选集"
      bind:value={episodeSearch}
      placeholder="搜索集数或小节标题…"
    />
  </div>

  <div class="course-drawer-list">
    {#each filteredPages as page}
      {@const epId = `${episode.bvid}:${page.cid}`}
      {@const epNotes = allNotes.filter((n) => n.episodeId === epId)}
      {@const epDue = activeCards.filter(
        (c) => c.episodeId === epId && c.dueAt <= Date.now(),
      ).length}
      <button
        class:active={page.page === episode.page}
        aria-current={page.page === episode.page ? "true" : undefined}
        disabled={busy}
        onclick={() => handlePageClick(page.page)}
      >
        <span class="episode-number">{String(page.page).padStart(2, "0")}</span>
        <span class="episode-copy">
          <strong>{page.title.replace(/^\d+[.\s·]+/, "")}</strong>
          <small>
            {clock(page.duration)}{episodeStatusLabel(epId)}{page.page === episode.page
              ? " · 当前"
              : ""}{transcriptEpIds.has(epId)
              ? epNotes.some(isNoteComplete)
                ? ""
                : " · 有文字稿"
              : " · 待转写"}{epDue ? ` · ${epDue}卡到期` : ""}
          </small>
        </span>
      </button>
    {:else}
      <p class="hint">没有匹配的分集。</p>
    {/each}
  </div>
</aside>
