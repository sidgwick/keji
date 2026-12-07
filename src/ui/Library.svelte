<script lang="ts">
  import { icon } from "./icons";
  import { episodeOfPage } from "../lib/batch";
  import {
    cardsTsv,
    isEpisodeMastered,
    isNoteComplete,
    isStableCard,
    quizSummary,
  } from "../lib/learn";
  import { openAnnoCount } from "../lib/annotations";
  import { cleanPreviewBody } from "../lib/model";
  import { clock } from "../lib/subtitles";
  import type { Episode, Note, NoteKind, Quiz, Review, Settings, StudyCard } from "../lib/types";

  type StatusFilter = "all" | "unmastered" | "active";
  type EpTab = "notes" | "transcript" | "assistant" | "quiz" | "cards";
  type EpRow = {
    ep: Episode;
    notes: Note[];
    primaryNote?: Note;
    displayTitle: string;
    mark?: Note["mark"];
    mastered: boolean;
    complete: boolean;
    running: boolean;
    openAnnos: number;
    quizPct?: number;
    dueCount: number;
    cardCount: number;
    hasTranscript: boolean;
    updatedAt: number;
  };
  type CourseGroup = {
    bvid: string;
    title: string;
    courseRep: Episode;
    totalPages: number;
    organizedCount: number;
    masteredCount: number;
    rows: EpRow[];
    unstudiedPages: Episode["pages"];
    nextPage?: Episode["pages"][number];
    latestAt: number;
  };

  export let allNotes: Note[];
  export let allQuizzes: Quiz[];
  export let allCards: StudyCard[];
  export let allReviews: Review[];
  export let allEpisodes: Episode[];
  export let transcriptEpIds: Set<string>;
  export let settings: Settings;
  export let busy: boolean;
  export let syncConflicts: { id: string; baseline?: string; updatedAt: number }[];
  export let recoveryPoints: { id: string; baseline?: string; updatedAt: number }[];
  export let mediaStats: {
    total: number;
    audio: number;
    video: number;
    clip: number;
    combined: number;
  };
  export let mediaAssetCount: number;
  export let labels: Record<NoteKind, string>;
  export let markLabels: Record<NonNullable<Note["mark"]>, string>;
  export let formatBytes: (bytes: number) => string;
  export let clampMenu: (node: HTMLDetailsElement) => { destroy: () => void };
  export let downloadFile: (name: string, body: string, type: string) => void;
  export let onOpenEpisode: (ep: Episode, kind?: NoteKind, tab?: EpTab) => void;
  export let onOpenDueCards: () => void;
  export let onGoSettingsStorage: () => void;
  export let onSyncNow: (dir: "both" | "pull" | "upload") => void;
  export let onExportBackup: () => void;
  export let onImportBackup: (file?: File) => void;
  export let onRestoreLatestRevision: () => void;
  export let onRestoreSnapshot: (snapshot: string) => void;
  export let onExportNoteZip: (note: Note) => void;
  export let onClearMediaCache: () => void;
  export let onRenameEpisodeNote: (note: Note) => void;
  export let onDeleteEpisodeNotes: (ep: Episode, epNotes: Note[]) => void;
  export let onNotify: (msg: string) => void;

  const kindOrder: NoteKind[] = ["detailed", "summary", "steps", "timeline", "custom"];
  let search = "";
  let statusFilter: StatusFilter = "all";
  let markFilter = "";
  let filtersOpen = false;
  let expandedCourses: Record<string, boolean> = {};

  const cleanTitle = (raw: string) => raw.replace(/^\d+[.\s·]+/, "").trim() || raw;
  const sortNotesByKind = (list: Note[]) =>
    [...list].sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind));

  $: episodeById = new Map(allEpisodes.map((ep) => [ep.id, ep]));
  $: activeCards = allCards.filter((c) => !c.suspended);
  $: dueCardCount = activeCards.filter((c) => c.dueAt <= Date.now()).length;
  $: todayReviews = allReviews.filter((r) => r.at >= new Date().setHours(0, 0, 0, 0)).length;
  $: stableCardCount = activeCards.filter(isStableCard).length;
  $: organizedEpIds = new Set(allNotes.filter(isNoteComplete).map((n) => n.episodeId));
  $: masteredEpCount = [
    ...new Set([
      ...organizedEpIds,
      ...allNotes.filter((n) => n.mark === "mastered").map((n) => n.episodeId),
    ]),
  ].filter((id) => isEpisodeMastered(id, allNotes, allQuizzes)).length;

  $: quizStats = allQuizzes.reduce(
    (acc, q) => {
      const sum = quizSummary(q);
      if (sum) {
        acc.total += sum.answered;
        acc.correct += sum.correct;
      }
      return acc;
    },
    { total: 0, correct: 0 },
  );

  $: courseGroups = (() => {
    const studiedSet = new Set<string>([
      ...allNotes.map((n) => n.episodeId),
      ...transcriptEpIds,
      ...allQuizzes.map((q) => q.episodeId),
      ...allCards.map((c) => c.episodeId),
    ]);
    const byBvid = new Map<string, { rep: Episode; epIds: Set<string> }>();
    for (const epId of studiedSet) {
      const ep = episodeById.get(epId);
      if (!ep) continue;
      const key = ep.bvid || ep.id;
      const entry = byBvid.get(key) || { rep: ep, epIds: new Set<string>() };
      if ((ep.pages?.length || 0) >= (entry.rep.pages?.length || 0)) entry.rep = ep;
      entry.epIds.add(epId);
      byBvid.set(key, entry);
    }

    const groups: CourseGroup[] = [];
    for (const [bvid, { rep, epIds }] of byBvid) {
      const rows: EpRow[] = [];
      for (const epId of epIds) {
        const ep = episodeById.get(epId);
        if (!ep) continue;
        const epNotes = sortNotesByKind(allNotes.filter((n) => n.episodeId === epId));
        const primaryNote = [...epNotes].sort(
          (a, b) =>
            (isNoteComplete(b) ? 1 : 0) - (isNoteComplete(a) ? 1 : 0) || b.updatedAt - a.updatedAt,
        )[0];
        const epQuiz = allQuizzes.find((q) => q.episodeId === epId);
        const qSum = quizSummary(epQuiz);
        const epCards = activeCards.filter((c) => c.episodeId === epId);
        const rawTitle =
          primaryNote?.title && primaryNote.title !== ep.title
            ? primaryNote.title
            : cleanTitle(ep.title);
        const mark =
          epNotes.find((n) => n.mark === "mastered")?.mark ||
          epNotes.find((n) => n.mark === "star")?.mark ||
          epNotes.find((n) => n.mark)?.mark;
        const openAnnos = epNotes.reduce((sum, n) => sum + openAnnoCount(n), 0);
        const updatedAt = Math.max(
          0,
          ...epNotes.map((n) => n.updatedAt),
          epQuiz?.updatedAt || 0,
          ...epCards.map((c) => c.createdAt || 0),
        );
        rows.push({
          ep,
          notes: epNotes,
          primaryNote,
          displayTitle: cleanTitle(rawTitle),
          mark,
          mastered: isEpisodeMastered(epId, allNotes, allQuizzes),
          complete: epNotes.some(isNoteComplete),
          running: epNotes.some((n) => n.state === "queued" || n.state === "running"),
          openAnnos,
          quizPct:
            qSum && qSum.answered === qSum.total
              ? Math.round((qSum.correct / qSum.total) * 100)
              : undefined,
          dueCount: epCards.filter((c) => c.dueAt <= Date.now()).length,
          cardCount: epCards.length,
          hasTranscript: transcriptEpIds.has(epId),
          updatedAt,
        });
      }
      rows.sort((a, b) => a.ep.page - b.ep.page || b.updatedAt - a.updatedAt);
      const pages = rep.pages?.length ? rep.pages : [];
      const unstudiedPages = pages.filter((p) => !epIds.has(`${rep.bvid}:${p.cid}`));
      const nextPage = pages.find((p) => !organizedEpIds.has(`${rep.bvid}:${p.cid}`));
      groups.push({
        bvid,
        title: rep.courseTitle,
        courseRep: rep,
        totalPages: pages.length || rows.length,
        organizedCount: rows.filter((r) => r.complete).length,
        masteredCount: rows.filter((r) => r.mastered).length,
        rows,
        unstudiedPages,
        nextPage,
        latestAt: Math.max(0, ...rows.map((r) => r.updatedAt)),
      });
    }
    return groups.sort((a, b) => b.latestAt - a.latestAt);
  })();

  $: totalStudiedCount = courseGroups.reduce((sum, c) => sum + c.rows.length, 0);
  $: hasActiveFilters = !!(search.trim() || statusFilter !== "all" || markFilter);

  $: filteredCourses = courseGroups
    .map((course) => {
      const q = search.trim().toLowerCase();
      const rows = course.rows.filter((row) => {
        const text = `${course.title} P${row.ep.page} ${row.displayTitle} ${row.notes.map((n) => `${n.title} ${n.markdown}`).join(" ")}`;
        const hitSearch = !q || text.toLowerCase().includes(q);
        const hitMark = !markFilter || row.mark === markFilter;
        const hitStatus =
          statusFilter === "all" ||
          (statusFilter === "unmastered" && row.complete && !row.mastered) ||
          (statusFilter === "active" && row.running);
        return hitSearch && hitMark && hitStatus;
      });
      return { ...course, rows };
    })
    .filter((course) => course.rows.length > 0);

  $: matchedEpCount = filteredCourses.reduce((sum, c) => sum + c.rows.length, 0);

  function openWeakQuiz() {
    const eps = [...organizedEpIds];
    if (!eps.length) {
      onNotify("还没有已整理的讲次，请先生成笔记。");
      return;
    }
    const rate = (id: string) => {
      const sum = quizSummary(allQuizzes.find((q) => q.episodeId === id));
      return !sum || sum.answered < sum.total ? -1 : sum.correct / sum.total;
    };
    const targetId = eps.sort((a, b) => rate(a) - rate(b))[0]!;
    const targetEp = episodeById.get(targetId);
    if (targetEp) onOpenEpisode(targetEp, undefined, "quiz");
  }

  function openUnstableCards() {
    if (dueCardCount) {
      onOpenDueCards();
      return;
    }
    const targetCard = activeCards.find((c) => !isStableCard(c)) || activeCards[0];
    const targetEp = targetCard ? episodeById.get(targetCard.episodeId) : undefined;
    if (!targetEp) {
      onNotify("目前还没有有效记忆闪卡，请先在课程中生成。");
      return;
    }
    onOpenEpisode(targetEp, undefined, "cards");
  }

  function openCoursePage(course: CourseGroup, page: Episode["pages"][number]) {
    const id = `${course.courseRep.bvid}:${page.cid}`;
    onOpenEpisode(episodeById.get(id) ?? episodeOfPage(course.courseRep, page), undefined, "notes");
  }
</script>

<div class="library-wrap">
  <div class="library-stats" aria-label="学习成效概况">
    <button
      class="stat-card"
      class:clickable={dueCardCount > 0 || activeCards.length > 0}
      onclick={onOpenDueCards}
    >
      <strong>{dueCardCount}</strong>
      <span>
        {dueCardCount ? "待复习闪卡 · 立即复习 →" : `今日已复习 ${todayReviews} 张 · 进入复习 →`}
      </span>
    </button>
    <button
      class="stat-card"
      class:clickable={organizedEpIds.size > 0}
      class:is-active={statusFilter === "unmastered"}
      onclick={() => (statusFilter = statusFilter === "unmastered" ? "all" : "unmastered")}
    >
      <strong>{masteredEpCount} / {organizedEpIds.size}</strong>
      <span>已掌握 / 已整理讲次{organizedEpIds.size > masteredEpCount ? " · 筛待掌握 →" : ""}</span>
    </button>
    <button class="stat-card" class:clickable={organizedEpIds.size > 0} onclick={openWeakQuiz}>
      <strong>
        {quizStats.total ? `${Math.round((quizStats.correct / quizStats.total) * 100)}%` : "--"}
      </strong>
      <span>
        {quizStats.total
          ? `首测正确率（${quizStats.total} 题）· 查薄弱项 →`
          : "首测正确率 · 去自测 →"}
      </span>
    </button>
    <button
      class="stat-card"
      class:clickable={activeCards.length > 0 || organizedEpIds.size > 0}
      onclick={openUnstableCards}
    >
      <strong>{stableCardCount} / {activeCards.length}</strong>
      <span>稳固卡片（≥21天）· {activeCards.length ? "去巩固 →" : "去生成 →"}</span>
    </button>
  </div>

  <div class="library-head">
    <h2>
      课程学习库
      <small class="hint">
        {hasActiveFilters
          ? `命中 ${matchedEpCount} / 共 ${totalStudiedCount} 讲`
          : `共 ${totalStudiedCount} 讲`}
      </small>
    </h2>
    <details class="menu" use:clampMenu>
      <summary class="secondary btn-sm">备份与管理 {@html icon("chevron", 13)}</summary>
      <div class="menu-panel">
        {#if settings.webdav.url}
          <button disabled={busy} onclick={() => onSyncNow("both")}>双向同步（WebDAV）</button>
          <button disabled={busy} onclick={() => onSyncNow("upload")}>上传到远程</button>
          <button disabled={busy} onclick={() => onSyncNow("pull")}>从远程拉取合并</button>
        {:else}
          <button onclick={onGoSettingsStorage}>配置 WebDAV 同步 →</button>
        {/if}
        <div class="menu-sep"></div>
        <button disabled={busy} onclick={onExportBackup}>导出完整备份 (.json)</button>
        <label class="file">
          导入完整备份
          <input
            id="lib-import"
            name="lib-import"
            type="file"
            accept=".json,application/json"
            onchange={(e) => onImportBackup(e.currentTarget.files?.[0])}
          />
        </label>
        <button disabled={busy} onclick={onRestoreLatestRevision}>恢复最近被覆盖的笔记</button>
        <button
          disabled={!allCards.length}
          onclick={() =>
            downloadFile(
              "KeJi-Note-全部闪卡.tsv",
              cardsTsv(allCards, allEpisodes),
              "text/tab-separated-values;charset=utf-8",
            )}
        >
          导出全部闪卡 (.tsv)
        </button>
        <div class="menu-sep"></div>
        <button disabled={busy || !mediaAssetCount} onclick={onClearMediaCache}>
          清理媒体缓存 · {formatBytes(mediaStats.total)}
        </button>
        {#if syncConflicts.length}
          <p class="menu-note">有 {syncConflicts.length} 份同步冲突：</p>
          {#each syncConflicts as c}
            <button
              onclick={() =>
                downloadFile(
                  `同步冲突-${c.updatedAt}.json`,
                  c.baseline || "",
                  "application/json;charset=utf-8",
                )}
            >
              下载冲突快照
            </button>
            <button disabled={busy || !c.baseline} onclick={() => onRestoreSnapshot(c.baseline!)}>
              恢复远端快照
            </button>
          {/each}
        {/if}
        {#each recoveryPoints as p}
          <button disabled={busy || !p.baseline} onclick={() => onRestoreSnapshot(p.baseline!)}>
            恢复本机 · {new Date(p.updatedAt).toLocaleDateString("zh-CN")}
          </button>
        {/each}
      </div>
    </details>
  </div>

  <div class="library-filters" class:filters-open={filtersOpen}>
    <input
      id="lib-search"
      name="lib-search"
      class="search"
      aria-label="搜索课程或笔记"
      bind:value={search}
      placeholder="搜索课程、讲次或正文…"
    />
    <button
      class="secondary filter-toggle"
      aria-expanded={filtersOpen}
      onclick={() => (filtersOpen = !filtersOpen)}
    >
      {@html icon("filter", 14)} 筛选
    </button>
    <div class="seg-tabs secondary-filter" aria-label="学习状态筛选">
      {#each [["all", "全部"], ["unmastered", "待掌握"], ["active", "进行中"]] as const as [val, label]}
        <button class:active={statusFilter === val} onclick={() => (statusFilter = val)}>
          {label}
        </button>
      {/each}
    </div>
    <select
      id="lib-mark"
      name="lib-mark"
      class="secondary-filter"
      aria-label="按学习标记筛选"
      bind:value={markFilter}
    >
      <option value="">全部标记</option>
      {#each Object.entries(markLabels) as [key, label]}<option value={key}>{label}</option>{/each}
    </select>
    {#if hasActiveFilters}
      <button
        class="ghost btn-sm"
        onclick={() => {
          search = "";
          statusFilter = "all";
          markFilter = "";
        }}
      >
        重置
      </button>
    {/if}
  </div>

  {#if settings.webdav.auto}<p class="hint" style="margin:8px 0 12px">
      WebDAV 自动同步已开启。
    </p>{/if}

  {#each filteredCourses as course (course.bvid)}
    <details class="course-group" open>
      <summary>
        <span class="chev">{@html icon("chevron", 14)}</span>
        <div class="course-summary-main">
          <div class="course-summary-top">
            <div>
              <div>{course.title}</div>
              <small>
                已整理 {course.organizedCount}/{course.totalPages} 讲 · 已掌握 {course.masteredCount}
                讲 · 最近更新 {new Date(course.latestAt).toLocaleString("zh-CN")}
              </small>
            </div>
            {#if course.nextPage}
              <button
                type="button"
                class="secondary btn-sm"
                onclick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openCoursePage(course, course.nextPage!);
                }}
              >
                续学 P{course.nextPage.page} →
              </button>
            {/if}
          </div>
          <div class="progress-bar" aria-hidden="true">
            <span
              style:width={`${Math.round((course.organizedCount / Math.max(1, course.totalPages)) * 100)}%`}
            ></span>
          </div>
        </div>
      </summary>

      <div class="list">
        {#each course.rows as row (row.ep.id)}
          <div class="library-row">
            <div
              class="library-ep-main"
              role="button"
              tabindex="0"
              onclick={() => onOpenEpisode(row.ep, row.primaryNote?.kind, "notes")}
              onkeydown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onOpenEpisode(row.ep, row.primaryNote?.kind, "notes");
                }
              }}
            >
              <div class="library-ep-title">
                <strong>P{row.ep.page} · {row.displayTitle}</strong>
                {#each row.notes as n (n.id)}
                  <button
                    type="button"
                    class="kind-chip"
                    class:is-draft={!isNoteComplete(n)}
                    title={`打开${labels[n.kind]}`}
                    onclick={(e) => {
                      e.stopPropagation();
                      onOpenEpisode(row.ep, n.kind, "notes");
                    }}
                  >
                    {labels[n.kind]}
                  </button>
                {/each}
                {#if row.mark}<span class="mark-pill {row.mark}">
                    {markLabels[row.mark]}
                  </span>{:else if row.mastered}<span class="mark-pill mastered">已掌握</span>{/if}
                {#if row.running}<span class="kind-tag">生成中</span>{/if}
              </div>
              {#if row.primaryNote?.markdown.trim()}<small>
                  {cleanPreviewBody(row.primaryNote.markdown)}
                </small>{/if}
              <small class="library-ep-meta">
                <span>{clock(row.ep.duration)}</span>
                {#if row.quizPct !== undefined}<span>自测 {row.quizPct}%</span>{/if}
                {#if row.openAnnos}<span>待解批注 {row.openAnnos}</span>{/if}
                {#if row.dueCount}<span>{row.dueCount} 卡到期</span>{:else if row.cardCount}<span>
                    {row.cardCount} 张卡
                  </span>{/if}
                {#if !row.primaryNote && row.hasTranscript}<span>已有文字稿</span>{/if}
                {#if row.updatedAt}<span>
                    {new Date(row.updatedAt).toLocaleString("zh-CN")}
                  </span>{/if}
              </small>
            </div>

            <details class="menu" use:clampMenu>
              <summary
                class="icon-btn"
                aria-label={`更多操作：P${row.ep.page} ${row.displayTitle}`}
              >
                {@html icon("more", 15)}
              </summary>
              <div class="menu-panel">
                <a href={row.ep.url} target="_blank" rel="noopener noreferrer">
                  原视频 {@html icon("external", 13)}
                </a>
                {#if row.primaryNote}
                  <button disabled={busy} onclick={() => onExportNoteZip(row.primaryNote!)}>
                    导出资源包 (.zip)
                  </button>
                  <button onclick={() => onRenameEpisodeNote(row.primaryNote!)}>重命名</button>
                {/if}
                {#if row.notes.length}
                  <div class="menu-sep"></div>
                  <button class="danger" onclick={() => onDeleteEpisodeNotes(row.ep, row.notes)}>
                    删除本讲笔记{row.notes.length > 1 ? `（${row.notes.length} 篇）` : ""}
                  </button>
                {/if}
              </div>
            </details>
          </div>
        {/each}

        {#if !hasActiveFilters && expandedCourses[course.bvid]}
          {#each course.unstudiedPages as page (page.cid)}
            <div class="library-row is-unstudied">
              <button type="button" onclick={() => openCoursePage(course, page)}>
                <span>
                  <strong>P{page.page} · {cleanTitle(page.title)}</strong><small>
                    {clock(page.duration)} · 未整理
                  </small>
                </span>
                <span class="hint row-action">打开 →</span>
              </button>
            </div>
          {/each}
        {/if}
      </div>

      {#if !hasActiveFilters && course.unstudiedPages.length}
        <div class="course-expand-foot">
          <button
            type="button"
            class="ghost btn-sm"
            onclick={() =>
              (expandedCourses = {
                ...expandedCourses,
                [course.bvid]: !expandedCourses[course.bvid],
              })}
          >
            {expandedCourses[course.bvid]
              ? `仅看已学习（${course.rows.length} 讲）`
              : `展开全部 ${course.totalPages} 讲（含 ${course.unstudiedPages.length} 讲未整理）`}
          </button>
        </div>
      {/if}
    </details>
  {:else}
    <p class="hint">还没有匹配的课程讲次。</p>
  {/each}
</div>
