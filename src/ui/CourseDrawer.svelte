<script lang="ts">
  import { onMount } from "svelte";
  import { icon } from "./icons";
  import { missingEpisodes } from "../lib/batch";
  import { groupByEpisode, isMasteredBy, isNoteComplete } from "../lib/learn";
  import { clock } from "../lib/subtitles";
  import {
    type Episode,
    type Job,
    type Note,
    type NoteKind,
    type Quiz,
    type StudyCard,
    isBusy,
  } from "../lib/types";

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

  $: notesByEp = groupByEpisode(allNotes);
  $: quizByEp = groupByEpisode(allQuizzes);
  $: cardsByEp = groupByEpisode(activeCards);
  $: bvidByEp = new Map(allEpisodes.map((e) => [e.id, e.bvid]));
  const mastered = (epId: string) =>
    isMasteredBy(notesByEp.get(epId) ?? [], quizByEp.get(epId)?.[0], cardsByEp.get(epId) ?? []);
  $: courseOrg = new Set(
    allNotes
      .filter((n) => isNoteComplete(n) && bvidByEp.get(n.episodeId) === episode.bvid)
      .map((n) => n.episodeId),
  ).size;
  $: courseMastered = episode.pages.filter((p) => mastered(`${episode.bvid}:${p.cid}`)).length;
  $: pendingEpisodes = missingEpisodes(episode, allNotes, jobs, selectedKind);
  $: readyNoteEpisodes = omniMode
    ? pendingEpisodes
    : pendingEpisodes.filter((p) => transcriptEpIds.has(p.id));
  $: missingAsrPages = episode.pages.filter(
    (p) => !transcriptEpIds.has(`${episode.bvid}:${p.cid}`),
  );
  $: missingAsrCount = missingAsrPages.length;
  // prettier-ignore
  const pageList = (pages: { page: number }[]) => pages.map((p) => `P${p.page}`).join("、");
  $: batchNoteText = readyNoteEpisodes.length
    ? `生成${labels[selectedKind]}：${pageList(readyNoteEpisodes)}`
    : "";
  $: batchAsrText = missingAsrCount ? `转写：${pageList(missingAsrPages)}` : "";
  $: filteredPages = episode.pages.filter((p) =>
    `${p.page} ${p.title}`.toLowerCase().includes(episodeSearch.trim().toLowerCase()),
  );

  function episodeStatusLabel(epId: string): string {
    if (mastered(epId)) return " · 已掌握";
    const epNotes = notesByEp.get(epId) ?? [];
    if (epNotes.some(isNoteComplete)) return " · 已整理";
    if (epNotes.some((n) => isBusy(n.state))) return " · 生成中";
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
    {#if readyNoteEpisodes.length || missingAsrCount}
      <details>
        <summary class="hint" style="cursor:pointer">查看将排队的讲次</summary>
        <p class="hint" style="margin:6px 0 0">{batchNoteText}<br />{batchAsrText}</p>
      </details>
    {/if}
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
      {@const epNotes = notesByEp.get(epId) ?? []}
      {@const epDue = (cardsByEp.get(epId) ?? []).filter((c) => c.dueAt <= Date.now()).length}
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
