<script lang="ts">
  import { onMount } from "svelte";
  import { browser } from "wxt/browser";
  import { icon } from "./icons";
  import { createJob, db } from "../lib/db";
  // prettier-ignore
  import {
    cardsTsv, createCard, noteContext, resetCard,
    previewIntervals, recallFeedback, reviewCard, submitQuizAnswers,
  } from "../lib/learn";
  import { getSettings } from "../lib/settings";
  import { clock, parseClock } from "../lib/subtitles";
  import { isFailed } from "../lib/types";
  import type { Episode, Job, Note, Quiz, StudyCard, StudySettings } from "../lib/types";

  export let episodeId: string;
  export let kind: "quiz" | "cards";
  export let active = true;
  export let quizzes: Quiz[] = [];
  export let cards: StudyCard[] = [];
  export let jobs: Job[] = [];
  export let episodes: Episode[] = [];
  export let notes: Note[] = [];
  export let hasModel = false;
  export let hasTranscript = false;
  export let hasNote = false;
  export let studySettings: StudySettings = {
    retention: 0.9,
    dailyLimit: 50,
    newLimit: 20,
    activeRecall: false,
    dailyNotify: false,
  };
  export let renderMarkdown: (text: string) => string;
  export let onTimeLink: (node: HTMLElement) => { destroy: () => void };
  export let onJump: (seconds: number, episodeId?: string) => Promise<void>;
  export let downloadFile: (name: string, body: string, type: string) => void;
  export let onNotify: (text: string) => void;
  export let onRetry: (job: Job) => Promise<void>;
  export let onConfirmAction: (
    title: string,
    body: string,
    okLabel?: string,
    danger?: boolean,
  ) => Promise<boolean>;
  export let onAskAssistant: (prompt: string, episodeId?: string) => void;
  export let onGoTranscript: (() => void) | undefined = undefined;
  export let onGoSettings: (() => void) | undefined = undefined;
  export let onGoCards: (() => void) | undefined = undefined;
  export let onExit: (() => void) | undefined = undefined;
  export let onConfirmCardsMode: (() => Promise<"append" | "replace" | null>) | undefined =
    undefined;
  export let onDraftCard: (
    front: string,
    back: string,
    start?: number,
    sourceId?: string,
  ) => Promise<void>;
  export let onBadge: (() => void) | undefined = undefined;
  export let allDue = false;

  const grades: [1 | 2 | 3 | 4, string][] = [
    [1, "重来"],
    [2, "困难"],
    [3, "良好"],
    [4, "容易"],
  ];
  const isPlainShort = (s: string) => s.length <= 72 && !/[\n`*$#[\]|>-]/.test(s);
  const cardMeta = (c: StudyCard) => {
    const s = (c.state || {}) as {
      reps?: number;
      lapses?: number;
      stability?: number;
      scheduledDays?: number;
      scheduleStatus?: string;
    };
    return {
      reps: s.reps ?? 0,
      lapses: s.lapses ?? 0,
      stability: s.stability ?? 0,
      days: s.scheduledDays ?? 0,
      status: s.scheduleStatus,
    };
  };
  function interleave(list: StudyCard[]): StudyCard[] {
    const map = new Map<string, StudyCard[]>();
    for (const c of list)
      (map.get(c.episodeId) || map.set(c.episodeId, []).get(c.episodeId)!).push(c);
    const out: StudyCard[] = [];
    const cols = [...map.values()];
    for (let i = 0; out.length < list.length; i++)
      for (const col of cols) if (col[i]) out.push(col[i]!);
    return out;
  }

  let flipped = false;
  let practiceAhead = false;
  let syncSchedule = false;
  let manageMode = false;
  let busy = false;
  let examMode = false;
  let examDraft: Record<string, number> = {};
  let nowTs = Date.now();
  let sessionIds: string[] = [];
  let sessionKey = "";
  let doneCount = 0;
  let sessionTotal = 0;
  let ratedIds = new Set<string>();
  // “重来”后等待到期回队的卡：本轮已计完成，但到期后允许再次入队
  let relearnIds = new Set<string>();
  let undoStack: { card: StudyCard; wasRelearn: boolean; saved: boolean }[] = [];
  let recallDraft = "";
  let recallOverride: boolean | null = null;
  let editingCardId = "";
  let editFront = "";
  let editBack = "";
  let editTime = "";
  let inlineEdit = false;
  let cardSearch = "";
  let cardFilter: "all" | "due" | "leech" | "suspended" = "all";
  let intervals: Partial<Record<1 | 2 | 3 | 4, string>> = {};

  const seed = Math.floor(Math.random() * 1e9);
  const mix = (s: string) =>
    [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0, seed);
  $: showRecall = recallOverride ?? studySettings.activeRecall;
  $: quiz = quizzes
    .filter((item) => item.episodeId === episodeId)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  $: allCards = cards.filter((item) => !item.deleted);
  $: currentCards = allCards.filter((item) => item.episodeId === episodeId);
  $: scopedCards = (allDue ? allCards : currentCards).filter((c) => !c.suspended);
  $: dueOrdered = (() => {
    const due = scopedCards.filter((c) => c.dueAt <= Math.max(nowTs, Date.now()));
    const dayBucket = (c: StudyCard) => Math.floor(c.dueAt / 86_400_000);
    const reviews = interleave(
      due
        .filter((c) => cardMeta(c).reps > 0)
        .sort((a, b) => dayBucket(a) - dayBucket(b) || mix(a.id) - mix(b.id)),
    ).slice(0, studySettings.dailyLimit);
    const news = interleave(
      due.filter((c) => cardMeta(c).reps === 0).sort((a, b) => mix(a.id) - mix(b.id)),
    ).slice(0, studySettings.newLimit ?? 20);
    return [...reviews, ...news];
  })();
  $: shortPending = scopedCards.filter((c) => {
    const m = cardMeta(c);
    return (
      (m.status === "learning" || m.status === "relearning") &&
      c.dueAt > nowTs &&
      c.dueAt - nowTs <= 20 * 60_000
    );
  });
  $: nextScopeKey = `${kind}:${allDue ? "all" : episodeId}:${practiceAhead ? 1 : 0}`;
  $: cardMap = new Map(scopedCards.map((c) => [c.id, c]));
  $: activeIds = sessionIds.filter((id) => cardMap.has(id));
  $: if (kind === "cards" && nextScopeKey !== sessionKey) {
    const base =
      practiceAhead && !dueOrdered.length
        ? interleave(scopedCards.toSorted((a, b) => a.dueAt - b.dueAt))
        : dueOrdered;
    sessionKey = nextScopeKey;
    doneCount = 0;
    flipped = false;
    inlineEdit = false;
    recallDraft = "";
    undoStack = [];
    ratedIds = new Set();
    relearnIds = new Set();
    sessionIds = base.map((c) => c.id);
    sessionTotal = sessionIds.length;
  } else if (kind === "cards" && !practiceAhead) {
    const extra = dueOrdered
      .map((c) => c.id)
      .filter((id) => !sessionIds.includes(id) && (!ratedIds.has(id) || relearnIds.has(id)));
    if (extra.length) {
      sessionIds = [...sessionIds, ...extra];
      sessionTotal += extra.length;
    }
  }
  $: card = activeIds.length ? cardMap.get(activeIds[0]!) : undefined;
  $: if (card) {
    const { id, dueAt } = card;
    const retention = studySettings.retention;
    void previewIntervals(card, retention).then((res) => {
      if (card?.id === id && card.dueAt === dueAt && studySettings.retention === retention)
        intervals = res;
    });
  }
  $: nextDueAt = scopedCards.length ? Math.min(...scopedCards.map((c) => c.dueAt)) : 0;
  $: job = jobs.findLast((item) => item.kind === kind && item.episodeId === episodeId);
  $: answeredCount = quiz ? Object.keys(quiz.answers).length : 0;
  $: correctCount = quiz ? quiz.questions.filter((q) => quiz.answers[q.id] === q.answer).length : 0;
  $: firstCount = quiz ? Object.keys(quiz.firstAnswers ?? quiz.answers).length : 0;
  $: firstCorrect = quiz
    ? quiz.questions.filter((q) => (quiz.firstAnswers ?? quiz.answers)[q.id] === q.answer).length
    : 0;
  $: canGenerate = !!episodeId && hasModel && (hasTranscript || hasNote);
  $: managePool = (allDue ? allCards : currentCards)
    .filter((c) => {
      const q = cardSearch.trim().toLowerCase();
      if (q && !`${c.front} ${c.back}`.toLowerCase().includes(q)) return false;
      return cardFilter === "suspended"
        ? !!c.suspended
        : !c.suspended &&
            (cardFilter !== "due" || c.dueAt <= nowTs) &&
            (cardFilter !== "leech" || cardMeta(c).lapses >= 2);
    })
    .toSorted((a, b) => (a.suspended ? 1 : 0) - (b.suspended ? 1 : 0) || a.dueAt - b.dueAt);
  $: recallDiff =
    card && flipped && recallDraft.trim() ? recallFeedback(recallDraft, card.back) : null;
  $: sourceCtx = card && flipped ? noteContext(notes, card.episodeId, card.start) : undefined;

  onMount(() => {
    const t = setInterval(() => (nowTs = Date.now()), 30_000);
    return () => clearInterval(t);
  });

  const episodeLabel = (id: string) => {
    const ep = episodes.find((i) => i.id === id);
    return ep ? `${ep.courseTitle} · 第 ${ep.page} 讲` : "";
  };
  const startEdit = (item: StudyCard) => {
    editFront = item.front;
    editBack = item.back;
    editTime = item.start !== undefined ? clock(item.start) : "";
  };

  async function generate() {
    if (
      kind === "quiz" &&
      quiz &&
      !(await onConfirmAction(
        "重新生成自测题",
        "将替换本讲现有自测题与作答记录，确定继续吗？",
        "重新生成",
        true,
      ))
    )
      return;
    busy = true;
    try {
      const mode =
        kind === "cards" && currentCards.length && onConfirmCardsMode
          ? await onConfirmCardsMode()
          : "replace";
      if (!mode) return;
      const settings = await getSettings();
      if (!settings.model.url || !settings.model.model) throw new Error("请先配置生成模型。");
      const transcript = (await db.transcripts.where("episodeId").equals(episodeId).toArray()).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      )[0];
      if (!transcript && !hasNote) throw new Error("请先获取文字稿或生成笔记。");
      const { key: _key, ...modelConfig } = settings.model;
      await db.jobs.add(
        createJob({
          kind,
          modelConfig,
          episodeId,
          resultId: transcript?.id,
          inputRevision: transcript?.revision,
          append: mode === "append",
        }),
      );
      await browser.runtime.sendMessage({ type: "enqueue" });
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy = false;
    }
  }

  async function redoQuiz(wrongOnly: boolean) {
    if (!quiz) return;
    const answers = wrongOnly ? { ...quiz.answers } : {};
    if (wrongOnly)
      for (const q of quiz.questions) if (answers[q.id] !== q.answer) delete answers[q.id];
    examDraft = {};
    await db.quizzes.update(quiz.id, {
      answers,
      firstAnswers: quiz.firstAnswers ?? { ...quiz.answers },
      updatedAt: Date.now(),
    });
  }

  async function submitExam() {
    if (quiz && Object.keys(examDraft).length) {
      await submitQuizAnswers(quiz.id, examDraft);
      examDraft = {};
    }
  }

  async function rate(value: 1 | 2 | 3 | 4) {
    if (!card || busy) return;
    busy = true;
    const prevCard = structuredClone(card);
    const saveSchedule = !practiceAhead || syncSchedule;
    try {
      let shortLearn = value === 1;
      let leech = false;
      if (saveSchedule) {
        const updated = await reviewCard(card.id, value, studySettings.retention);
        const meta = cardMeta(updated);
        shortLearn =
          value === 1 ||
          (value < 4 &&
            (meta.status === "learning" || meta.status === "relearning") &&
            updated.dueAt - Date.now() <= 20 * 60_000);
        // 遗忘 ≥4 次的困难卡自动暂停，避免无效重复挤占每日额度
        if (value === 1 && meta.lapses >= 4 && !updated.suspended) {
          leech = true;
          await db.cards.update(updated.id, { suspended: true });
        }
        onBadge?.();
      }
      const requeue = !leech && (value === 1 || (shortLearn && activeIds.length > 1));
      const rest = activeIds.slice(1);
      undoStack = [...undoStack, { card: prevCard, wasRelearn: requeue, saved: saveSchedule }];
      // “重来”按 FSRS 到期时间回队（约 1 分钟后），不立即重刷造成流畅错觉
      if (requeue && saveSchedule && value === 1) {
        ratedIds.add(card.id);
        relearnIds.add(card.id);
        sessionIds = rest;
        doneCount += 1;
        onNotify("已安排稍后重练，到期后自动回到队列。");
      } else if (requeue) {
        const pos = value === 1 ? Math.min(2, rest.length) : rest.length;
        sessionIds = [...rest.slice(0, pos), card.id, ...rest.slice(pos)];
        if (value === 1 && !rest.length) onNotify("已加入本轮重练，请再次巩固。");
      } else {
        ratedIds.add(card.id);
        relearnIds.delete(card.id);
        sessionIds = rest;
        doneCount += 1;
        // prettier-ignore
        if (leech) onNotify("此卡已遗忘 4 次，自动暂停。建议到「管理」拆成更小的卡或改写问法后恢复。");
      }
      flipped = false;
      inlineEdit = false;
      recallDraft = "";
      nowTs = Date.now();
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy = false;
    }
  }

  async function undoRate() {
    const last = undoStack.at(-1);
    if (!last || busy) return;
    busy = true;
    try {
      if (last.saved) {
        await db.cards.put(last.card);
        const rev = await db.reviews.where("cardId").equals(last.card.id).last();
        if (rev) await db.reviews.delete(rev.id);
        onBadge?.();
      }
      undoStack = undoStack.slice(0, -1);
      // 撤销后必须能立即重评：从已评集合移除，卡片回到队首
      ratedIds.delete(last.card.id);
      relearnIds.delete(last.card.id);
      sessionIds = [last.card.id, ...sessionIds.filter((id) => id !== last.card.id)];
      if (!last.wasRelearn || last.saved) doneCount = Math.max(0, doneCount - 1);
      flipped = false;
      inlineEdit = false;
    } finally {
      busy = false;
    }
  }

  function onKey(event: KeyboardEvent) {
    if (
      !active ||
      kind !== "cards" ||
      manageMode ||
      inlineEdit ||
      document.querySelector("dialog[open]")
    )
      return;
    const el = event.target as HTMLElement | null;
    const typing =
      el &&
      (el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        (el.tagName === "INPUT" &&
          !["checkbox", "button", "radio"].includes((el as HTMLInputElement).type)));
    if (
      (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === "z" &&
      undoStack.length &&
      !typing
    ) {
      event.preventDefault();
      void undoRate();
      return;
    }
    if (!card || typing) return;
    if (event.code === "Space" && el?.tagName !== "BUTTON") {
      event.preventDefault();
      flipped = !flipped;
    } else if (flipped && ["1", "2", "3", "4"].includes(event.key)) {
      event.preventDefault();
      void rate(Number(event.key) as 1 | 2 | 3 | 4);
    }
  }

  async function saveCardEdit(item: StudyCard) {
    if (!editFront.trim() || !editBack.trim()) return;
    await db.cards.update(item.id, {
      front: editFront.trim(),
      back: editBack.trim(),
      start: parseClock(editTime),
    });
    editingCardId = "";
    inlineEdit = false;
    onNotify("闪卡已更新。");
  }

  async function resetCardProgress(item: StudyCard) {
    // prettier-ignore
    const ok = await onConfirmAction("重置记忆进度", `将清空「${item.front}」的复习历史与排期，按新卡从今天重新学习。卡片内容不变。`, "重置进度", true);
    if (!ok) return;
    await resetCard(item.id, studySettings.retention);
    ratedIds.delete(item.id);
    relearnIds.delete(item.id);
    onBadge?.();
    onNotify("已重置为新卡，今天到期。");
  }

  async function toggleSuspend(item: StudyCard) {
    const next = !item.suspended;
    // prettier-ignore
    if (next) { ratedIds.add(item.id); relearnIds.delete(item.id); }
    else ratedIds.delete(item.id);
    await db.cards.update(item.id, { suspended: next });
    if (next && !manageMode) {
      sessionIds = activeIds.slice(1);
      flipped = false;
      inlineEdit = false;
    }
    onBadge?.();
    onNotify(next ? "已暂停此卡（可在管理中恢复）。" : "已恢复此卡复习。");
  }

  async function deleteCard(item: StudyCard) {
    if (!(await onConfirmAction("删除闪卡", `确定删除「${item.front}」？`, "删除", true))) return;
    await db.cards.update(item.id, { deleted: true });
    onBadge?.();
    onNotify("闪卡已删除。");
  }

  // 转闪卡背面只放正确结论，一卡一点；解析走「问助教」，不塞进记忆卡
  // prettier-ignore
  const quizFront = (q: Quiz["questions"][number]) =>
    q.prompt.replace(/^(?:根据(?:课程)?素材[，,]?|视频中|素材中|下列关于|以下哪项(?:关于)?)/g, "").trim() || q.prompt;
  const draftQuizCard = (q: Quiz["questions"][number]) =>
    onDraftCard(quizFront(q), q.options[q.answer] ?? "", q.start, q.id);

  // 错题一键入复习：明天到期，避免当场重做的流畅错觉
  async function wrongToCard(q: Quiz["questions"][number]) {
    // prettier-ignore
    const card = await createCard(episodeId, quizFront(q), q.options[q.answer] ?? "", q.start, studySettings.retention, q.id);
    await db.cards.update(card.id, { dueAt: Date.now() + 86_400_000 });
    onBadge?.();
    onNotify("错题已加入复习，明天到期。");
  }

  async function copyStudy() {
    const text =
      kind === "quiz"
        ? quiz?.questions
            .map(
              ({ prompt, options, answer, explanation }) =>
                `${prompt}\n${options.join(" / ")}\n答案：${options[answer]}\n${explanation}`,
            )
            .join("\n\n") || ""
        : cardsTsv(allDue ? dueOrdered : currentCards, episodes);
    try {
      await navigator.clipboard.writeText(text);
      onNotify("已复制到剪贴板。");
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const exportAnki = (all: boolean) =>
    downloadFile(
      all ? "KeJi-Note-全部闪卡.tsv" : "KeJi-Note-本节闪卡.tsv",
      cardsTsv(all ? allCards : currentCards, episodes),
      "text/tab-separated-values;charset=utf-8",
    );
</script>

<svelte:window onkeydown={onKey} />

{#snippet genBtn(cls: string, label: string)}
  <button
    class={cls}
    disabled={busy || !canGenerate || job?.state === "running" || job?.state === "queued"}
    onclick={generate}
  >
    {label}
  </button>
{/snippet}

<!-- 空态出路：可生成则生成，缺模型去配置，缺素材去准备文字稿 -->
{#snippet genOrGo(label: string)}
  {#if canGenerate}
    {@render genBtn("primary", label)}
  {:else if !hasModel && onGoSettings}
    <button class="primary" onclick={onGoSettings}>去配置模型</button>
  {:else if onGoTranscript}
    <span class="hint">出题与出卡需要文字稿或已完成的笔记作为依据。</span>
    <button class="primary" onclick={onGoTranscript}>去准备文字稿</button>
  {/if}
{/snippet}

{#snippet cardBody(text: string, epId = episodeId)}
  {#if isPlainShort(text)}
    <h2>{text}</h2>
  {:else}
    <!-- 全库复习时卡片可能属于其他讲，时间链接必须落到卡片自己的讲 -->
    <!-- prettier-ignore -->
    <div class="preview card-rich" data-episode={epId} use:onTimeLink>{@html renderMarkdown(text)}</div>
  {/if}
{/snippet}

{#snippet cardEditor(item: StudyCard, onCancel: () => void)}
  <div class="fields" style="width:100%;text-align:left">
    <input
      id="card-edit-front"
      name="card-edit-front"
      aria-label="正面问题"
      bind:value={editFront}
    />
    <textarea
      id="card-edit-back"
      name="card-edit-back"
      rows="2"
      aria-label="背面答案"
      bind:value={editBack}></textarea>
    <div class="toolbar" style="justify-content:space-between">
      <input
        id="card-edit-time"
        name="card-edit-time"
        aria-label="时间点"
        bind:value={editTime}
        placeholder="可选如 12:30"
        style="width:130px"
      />
      <div class="actions">
        <!-- prettier-ignore -->
        <button class="ghost btn-sm muted" onclick={() => resetCardProgress(item)} title="清空这张卡的记忆排期，按新卡重新学习">重置进度</button>
        <button class="secondary btn-sm" onclick={onCancel}>取消</button>
        <button class="primary btn-sm" onclick={() => saveCardEdit(item)}>保存</button>
      </div>
    </div>
  </div>
{/snippet}

<div class="study-page">
  {#if job && job.state !== "done"}
    <div class="job" role="status">
      <span>{job.stage}</span>
      {#if job.error}<span class="error">{job.error.replace(/^Error:\s*/i, "")}</span>{/if}
      {#if isFailed(job.state)}
        <div class="actions">
          <button class="ghost btn-sm" onclick={() => onRetry(job!)}>重试</button>
        </div>
      {/if}
    </div>
  {/if}

  {#if episodeId && !canGenerate}
    <div class="checklist">
      <div class="check-item">
        <span>模型连接：{hasModel ? "已配置" : "未配置"}</span>
        {#if !hasModel && onGoSettings}
          <button class="ghost btn-sm" onclick={onGoSettings}>去配置模型</button>
        {/if}
      </div>
      <div class="check-item">
        <span>课程素材：{hasTranscript || hasNote ? "已就绪" : "暂无文字稿或笔记"}</span>
        {#if !hasTranscript && !hasNote && onGoTranscript}
          <button class="ghost btn-sm" onclick={onGoTranscript}>去准备文字稿</button>
        {/if}
      </div>
    </div>
  {/if}

  {#if kind === "quiz"}
    {@const quizDone =
      !!quiz && quiz.questions.length > 0 && answeredCount === quiz.questions.length}
    <div class="toolbar" style="justify-content:space-between;margin-bottom:12px">
      <span class="hint">
        {#if quiz}
          已作答 {answeredCount}/{quiz.questions.length} 题 · 正确 {correctCount}{answeredCount
            ? `（${Math.round((correctCount / answeredCount) * 100)}%）`
            : ""}{firstCount && (firstCorrect !== correctCount || firstCount !== answeredCount)
            ? ` · 首答 ${firstCorrect}/${firstCount}`
            : ""}
        {:else}
          根据本讲内容生成随堂自测
        {/if}
      </span>
      {#if quiz || !episodeId}
        <div class="toolbar">
          {#if quiz}
            {#if !quizDone}
              <div class="seg-tabs" aria-label="判分模式">
                <button class:active={!examMode} onclick={() => (examMode = false)}>即时</button>
                <button class:active={examMode} onclick={() => (examMode = true)}>交卷</button>
              </div>
            {/if}
            <button
              class="secondary btn-sm"
              disabled={!quiz.questions.some(
                (q) => quiz.answers[q.id] !== undefined && quiz.answers[q.id] !== q.answer,
              )}
              onclick={() => redoQuiz(true)}
            >
              重做错题
            </button>
            <button
              class="secondary btn-sm"
              disabled={!answeredCount}
              onclick={() => redoQuiz(false)}
            >
              全部重做
            </button>
            <button class="secondary btn-sm" onclick={copyStudy}>
              {@html icon("copy", 13)} 复制
            </button>
          {/if}
          {#if episodeId && quiz}
            {@render genBtn("secondary btn-sm", "重新生成")}
          {/if}
        </div>
      {/if}
    </div>
    {#if quiz}
      {#if quizDone}
        <div
          class="panel toolbar"
          style="margin:0 0 12px;padding:10px 14px;justify-content:space-between"
        >
          <div>
            <strong>
              本讲自测完成：{correctCount}/{quiz.questions.length} 题正确（{Math.round(
                (correctCount / quiz.questions.length) * 100,
              )}%）
            </strong>
            <span class="hint" style="margin-left:8px">
              {correctCount === quiz.questions.length
                ? "理解扎实，可进入闪卡巩固"
                : "建议重做错题或将薄弱点转为闪卡"}
            </span>
          </div>
          <div class="toolbar">
            {#if correctCount < quiz.questions.length}
              <button class="secondary btn-sm" onclick={() => redoQuiz(true)}>重做错题</button>
            {/if}
            {#if onGoCards}
              <button class="primary btn-sm" onclick={onGoCards}>去闪卡巩固 →</button>
            {/if}
          </div>
        </div>
      {/if}
      <div class="questions">
        {#each quiz.questions as question, index}
          {@const chosen = quiz.answers[question.id]}
          {@const answered = chosen !== undefined}
          {@const cardExists = allCards.some(
            (c) => c.episodeId === episodeId && c.sourceId === question.id,
          )}
          {@const hasInlineStamp = /\[\d+(?::\d{2}){1,2}\]/.test(question.explanation)}
          <section class="question">
            <h3>{index + 1}. {question.prompt}</h3>
            <div class="choices">
              {#each question.options as option, choice}
                <button
                  disabled={answered}
                  class:is-picked={examMode && !answered && examDraft[question.id] === choice}
                  class:is-correct={answered && choice === question.answer}
                  class:is-wrong={answered && chosen === choice && choice !== question.answer}
                  onclick={() =>
                    examMode
                      ? (examDraft = { ...examDraft, [question.id]: choice })
                      : submitQuizAnswers(quiz.id, { [question.id]: choice })}
                >
                  {String.fromCharCode(65 + choice)}. {option}
                </button>
              {/each}
            </div>
            {#if answered}
              <div
                class={chosen === question.answer ? "correct" : "incorrect"}
                style="margin-top:10px"
              >
                <strong>
                  {chosen === question.answer
                    ? "回答正确"
                    : `正确答案：${String.fromCharCode(65 + question.answer)}`}
                </strong>
                <div class="preview" style="font-size:13.5px;margin-top:4px" use:onTimeLink>
                  {@html renderMarkdown(question.explanation)}
                </div>
              </div>
              <div class="toolbar" style="margin-top:8px">
                {#if question.start !== undefined && !hasInlineStamp}
                  <button class="ghost btn-sm" onclick={() => onJump(question.start!, episodeId)}>
                    回看 {clock(question.start)}
                  </button>
                {/if}
                {#if chosen !== question.answer}
                  <!-- prettier-ignore -->
                  <button class="primary btn-sm" disabled={cardExists} onclick={() => wrongToCard(question)}>
                    {cardExists ? "已加入复习 ✓" : "错题加入复习"}
                  </button>
                {/if}
                <button
                  class="secondary btn-sm"
                  disabled={cardExists}
                  onclick={() => draftQuizCard(question)}
                >
                  {cardExists
                    ? "已转闪卡 ✓"
                    : chosen === question.answer
                      ? "巩固此题 · 转闪卡"
                      : "转为闪卡"}
                </button>
                <button
                  class="ghost btn-sm"
                  onclick={() =>
                    onAskAssistant(
                      chosen === question.answer
                        ? `关于自测第 ${index + 1} 题「${question.prompt}」，我想进一步确认理解边界：\n${question.explanation}`
                        : `我在随堂自测做错了这道题：\n题目：${question.prompt}\n我选了：${question.options[chosen]}\n正确答案：${question.options[question.answer]}\n请结合课程帮我剖析错因和核心概念。`,
                    )}
                >
                  向助教追问 →
                </button>
              </div>
            {/if}
          </section>
        {/each}
      </div>
      {#if examMode && Object.keys(examDraft).length}
        <div class="actions" style="margin-bottom:14px">
          <button class="primary" onclick={submitExam}>
            交卷判分（{Object.keys(examDraft).length} 题）
          </button>
        </div>
      {/if}
    {:else}
      <div class="panel transcript-empty">
        <strong>还没有随堂自测题</strong>
        <span class="hint">根据本节内容生成 5–8 道覆盖概念辨析与场景应用的单选题。</span>
        {#if episodeId}
          {@render genOrGo("生成 5–8 道题")}
        {/if}
      </div>
    {/if}
  {:else}
    <div class="toolbar" style="justify-content:space-between;margin-bottom:12px">
      <div class="toolbar">
        {#if episodeId}
          <div class="seg-tabs" aria-label="闪卡范围">
            <button
              class:active={!allDue}
              onclick={() => {
                allDue = false;
                practiceAhead = false;
              }}
            >
              本讲
            </button>
            <button
              class:active={allDue}
              onclick={() => {
                allDue = true;
                practiceAhead = false;
              }}
            >
              全库到期
            </button>
          </div>
        {/if}
        <div class="seg-tabs" aria-label="闪卡视图">
          <button class:active={!manageMode} onclick={() => (manageMode = false)}>
            复习 ({activeIds.length})
          </button>
          <button class:active={manageMode} onclick={() => (manageMode = true)}>
            管理 ({(allDue ? allCards : currentCards).length})
          </button>
        </div>
      </div>
      <div class="toolbar">
        {#if manageMode && episodeId}
          <button class="secondary btn-sm" onclick={() => onDraftCard("", "")}>
            {@html icon("plus", 13)} 新建闪卡
          </button>
        {/if}
        {#if scopedCards.length || allCards.length}
          <details class="menu">
            <summary class="secondary btn-sm">导出 {@html icon("chevron", 13)}</summary>
            <div class="menu-panel">
              <button disabled={!scopedCards.length} onclick={copyStudy}>复制当前文本</button>
              {#if episodeId}
                <button disabled={!currentCards.length} onclick={() => exportAnki(false)}>
                  导出本节 TSV
                </button>
              {/if}
              <button disabled={!allCards.length} onclick={() => exportAnki(true)}>
                导出全库 TSV
              </button>
            </div>
          </details>
        {/if}
        {#if episodeId && (currentCards.length || manageMode)}
          {@render genBtn("secondary btn-sm", "生成 6–12 张卡")}
        {/if}
      </div>
    </div>

    {#if manageMode}
      <div class="toolbar" style="margin-bottom:10px">
        <input
          id="card-search"
          name="card-search"
          aria-label="搜索闪卡"
          bind:value={cardSearch}
          placeholder="搜索闪卡问题或答案…"
          style="flex:1 1 180px;min-height:var(--h-sm)"
        />
        <select
          id="card-filter"
          name="card-filter"
          aria-label="筛选闪卡状态"
          bind:value={cardFilter}
          style="width:auto;min-height:var(--h-sm)"
        >
          {#each [["all", "全部有效"], ["due", "当前到期"], ["leech", "困难卡（遗忘≥2）"], ["suspended", "已暂停"]] as [v, l]}
            <option value={v}>{l}</option>
          {/each}
        </select>
      </div>
      {#if managePool.length}
        <div class="list">
          {#each managePool as item (item.id)}
            {@const m = cardMeta(item)}
            <div class="library-row" style="align-items:flex-start;flex-direction:column;gap:8px">
              {#if editingCardId === item.id}
                {@render cardEditor(item, () => (editingCardId = ""))}
              {:else}
                <div class="toolbar" style="width:100%;justify-content:space-between">
                  <strong>{item.front}</strong>
                  <div class="toolbar">
                    {#if item.start !== undefined}
                      <button
                        class="ghost btn-sm"
                        onclick={() => onJump(item.start!, item.episodeId)}
                      >
                        {clock(item.start)}
                      </button>
                    {/if}
                    <button class="ghost btn-sm muted" onclick={() => toggleSuspend(item)}>
                      {item.suspended ? "恢复" : "暂停"}
                    </button>
                    <button
                      class="icon-btn"
                      aria-label="编辑闪卡"
                      onclick={() => {
                        editingCardId = item.id;
                        startEdit(item);
                      }}
                    >
                      {@html icon("edit", 14)}
                    </button>
                    <button
                      class="icon-btn danger"
                      aria-label="删除闪卡"
                      onclick={() => deleteCard(item)}
                    >
                      {@html icon("trash", 14)}
                    </button>
                  </div>
                </div>
                <div class="hint">{item.back}</div>
                <div class="hint">
                  {item.suspended
                    ? "已暂停"
                    : m.reps === 0
                      ? "新卡"
                      : m.status === "learning" || m.status === "relearning"
                        ? "学习中"
                        : "复习中"}
                  · 稳定 {Math.round(m.stability)}天 · 遗忘 {m.lapses} 次 · {item.dueAt <= nowTs
                    ? "已到期"
                    : `下次 ${new Date(item.dueAt).toLocaleDateString("zh-CN")}`}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {:else}
        <p class="hint">当前范围没有匹配的闪卡。</p>
      {/if}
    {:else if card}
      {#if practiceAhead}
        <div class="cram-banner" role="note">
          <span>提前练习 · 默认不改 FSRS 记忆排期</span>
          <label class="check" for="sync-schedule">
            <input
              id="sync-schedule"
              name="sync-schedule"
              type="checkbox"
              bind:checked={syncSchedule}
            />
            同步更新排期
          </label>
        </div>
      {/if}
      <div class="study-card">
        <div class="progress-bar" style="width:100%" aria-hidden="true">
          <span style:width={`${Math.round((doneCount / Math.max(1, sessionTotal)) * 100)}%`}
          ></span>
        </div>
        <div class="toolbar" style="width:100%;justify-content:space-between">
          <span class="hint">
            {allDue ? episodeLabel(card.episodeId) || "全库复习" : "当前分集"} · 已完成 {doneCount}/{sessionTotal}
            · 剩余 {activeIds.length} 张
          </span>
          <div class="toolbar">
            {#if onExit}
              <button class="ghost btn-sm muted" onclick={onExit}>← 返回课程</button>
            {/if}
            {#if !flipped && !inlineEdit}
              <label class="check hint" for="recall-toggle" style="font-size:12px">
                <input
                  id="recall-toggle"
                  name="recall-toggle"
                  type="checkbox"
                  checked={showRecall}
                  onchange={() => (recallOverride = !showRecall)}
                />
                先写回忆
              </label>
            {/if}
          </div>
        </div>
        {#if inlineEdit}
          {@render cardEditor(card, () => (inlineEdit = false))}
        {:else if !flipped}
          {@render cardBody(card.front, card.episodeId)}
          {#if showRecall}
            <textarea
              id="recall-draft"
              name="recall-draft"
              rows="2"
              aria-label="主动回忆输入"
              bind:value={recallDraft}
              placeholder="先试着写下核心要点再核对（Ctrl/Cmd+Enter 翻面）…"
              onkeydown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  flipped = true;
                }
              }}
              style="max-width:520px"></textarea>
          {/if}
          <button class="primary" onclick={() => (flipped = true)}>显示答案（Space）</button>
          {#if !showRecall}
            <p class="hint" style="margin:0">先在心里想一想答案，再翻面核对，记忆更牢。</p>
          {/if}
        {:else}
          <p class="hint" style="margin:0;max-width:640px">{card.front}</p>
          {@render cardBody(card.back, card.episodeId)}
          {#if sourceCtx}
            <!-- prettier-ignore -->
            <details data-episode={card.episodeId} style="max-width:640px;width:100%;text-align:left">
              <summary class="hint" style="cursor:pointer">来自笔记：{sourceCtx.heading}</summary>
              <div class="preview" use:onTimeLink>{@html renderMarkdown(sourceCtx.body)}</div>
            </details>
          {/if}
          {#if recallDiff}
            <div class="recall-box">
              <div class="hint">你的回忆（关键词命中 {recallDiff.score}%）：{recallDraft}</div>
              {#if recallDiff.matched.length || recallDiff.missed.length}
                <div class="recall-tags">
                  {#each recallDiff.matched as t}<span class="tag-hit">✓ {t}</span>{/each}
                  {#each recallDiff.missed as t}<span class="tag-miss">漏 {t}</span>{/each}
                </div>
              {/if}
            </div>
          {/if}
          <div class="ratings">
            {#each grades as [grade, label]}
              <button
                class="secondary rating-btn grade-{grade}"
                disabled={busy}
                onclick={() => rate(grade)}
              >
                <span>{grade}. {label}</span>
                <small>
                  {practiceAhead && !syncSchedule ? "不改排期" : intervals[grade] || ""}
                </small>
              </button>
            {/each}
          </div>
          <div class="toolbar muted" style="font-size:12px">
            {#if card.start !== undefined}
              <button class="ghost btn-sm" onclick={() => onJump(card!.start!, card!.episodeId)}>
                回看 {clock(card.start)}
              </button>
            {/if}
            <button
              class="ghost btn-sm muted"
              onclick={() => {
                startEdit(card!);
                inlineEdit = true;
              }}
            >
              编辑
            </button>
            <button class="ghost btn-sm muted" onclick={() => toggleSuspend(card!)}>暂停</button>
            <button
              class="ghost btn-sm muted"
              onclick={() =>
                onAskAssistant(
                  `我对这张闪卡有疑问：\n问题：${card!.front}\n答案：${card!.back}\n请帮我结合课程原理解释清楚。`,
                  card!.episodeId,
                )}
            >
              问助教
            </button>
          </div>
        {/if}
      </div>
    {:else}
      <div class="panel transcript-empty">
        <strong>{scopedCards.length ? "本轮到期闪卡已全部复习" : "当前还没有有效记忆闪卡"}</strong>
        <span class="hint">
          {scopedCards.length
            ? `共 ${scopedCards.length} 张闪卡，下次最早到期：${new Date(nextDueAt).toLocaleString("zh-CN")}`
            : "基于 FSRS 间隔重复算法生成 6–12 张问答卡片，支持导出到 Anki。"}
        </span>
        {#if shortPending.length}
          <span class="hint">
            另有 {shortPending.length} 张短时巩固卡将于 {Math.max(
              1,
              Math.ceil((Math.min(...shortPending.map((c) => c.dueAt)) - nowTs) / 60_000),
            )} 分钟内到期复测。
          </span>
        {/if}
        <div class="toolbar">
          {#if undoStack.length}
            <button class="secondary btn-sm" onclick={undoRate}>撤销上一步 (Ctrl+Z)</button>
          {/if}
          {#if onExit}
            <button class="secondary btn-sm" onclick={onExit}>← 返回课程</button>
          {/if}
          {#if scopedCards.length}
            <button
              class="secondary btn-sm"
              onclick={() => {
                practiceAhead = true;
                syncSchedule = false;
                sessionKey = "";
              }}
            >
              提前练习全部（{scopedCards.length} 张）
            </button>
          {:else if episodeId && !allDue}
            {@render genOrGo("生成 6–12 张卡")}
          {:else if !episodeId && onExit}
            <button class="primary" onclick={onExit}>去课程生成闪卡</button>
          {/if}
        </div>
      </div>
    {/if}
  {/if}
</div>
