<script lang="ts">
  import { onMount } from "svelte";
  import { liveQuery } from "dexie";
  import { browser } from "wxt/browser";
  import { icon } from "./icons";
  import { createJob, db } from "../lib/db";
  import { answerQuestion, cardsTsv, previewIntervals, reviewCard } from "../lib/learn";
  import { getSettings } from "../lib/settings";
  import { clock } from "../lib/subtitles";
  import type { Episode, Job, Quiz, StudyCard } from "../lib/types";

  export let episodeId: string;
  export let kind: "quiz" | "cards";
  export let cards: StudyCard[] = [];
  export let jobs: Job[] = [];
  export let episodes: Episode[] = [];
  export let hasModel = false;
  export let hasTranscript = false;
  export let onJump: (seconds: number, episodeId?: string) => Promise<void>;
  export let downloadFile: (name: string, body: string, type: string) => void;
  export let onNotify: (text: string) => void;
  export let onRetry: (job: Job) => Promise<void>;
  export let onBack: (() => void) | undefined = undefined;
  export let onGoTranscript: (() => void) | undefined = undefined;
  export let onGoSettings: (() => void) | undefined = undefined;
  export let onConfirmCardsMode: (() => Promise<"append" | "replace" | null>) | undefined = undefined;
  export let allDue = false;

  const grades: [1 | 2 | 3 | 4, string][] = [[1, "重来"], [2, "困难"], [3, "良好"], [4, "容易"]];
  let quizzes: Quiz[] = [];
  let flipped = false, practiceAhead = false, manageMode = false, busy = false;
  let reviewedCards = 0;
  let editingCardId = "", editFront = "", editBack = "";
  let intervals: Partial<Record<1 | 2 | 3 | 4, string>> = {};

  $: quiz = quizzes.filter((item) => item.episodeId === episodeId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  $: allCards = cards.filter((item) => !item.deleted);
  $: currentCards = allCards.filter((item) => item.episodeId === episodeId);
  $: scopedCards = allDue ? allCards : currentCards;
  $: dueCards = scopedCards.filter((item) => item.dueAt <= Date.now());
  $: activeQueue = practiceAhead && !dueCards.length ? scopedCards : dueCards;
  $: card = activeQueue[reviewedCards % Math.max(1, activeQueue.length)];
  $: if (card) void previewIntervals(card).then((res) => (intervals = res));
  $: nextDueAt = scopedCards.length ? Math.min(...scopedCards.map((c) => c.dueAt)) : 0;
  $: job = jobs.findLast((item) => item.kind === kind && item.episodeId === episodeId);
  $: answeredCount = quiz ? Object.keys(quiz.answers).length : 0;
  $: correctCount = quiz ? quiz.questions.filter((q) => quiz.answers[q.id] === q.answer).length : 0;
  $: canGenerate = !!episodeId && hasModel && hasTranscript;

  onMount(() => {
    const subscription = liveQuery(() => db.quizzes.toArray()).subscribe((value) => (quizzes = value));
    return () => subscription.unsubscribe();
  });

  function episodeLabel(id: string) {
    const ep = episodes.find((item) => item.id === id);
    return ep ? `${ep.courseTitle} · 第 ${ep.page} 讲` : "";
  }

  async function generate() {
    busy = true;
    try {
      let append = false;
      if (kind === "cards" && currentCards.length && onConfirmCardsMode) {
        const choice = await onConfirmCardsMode();
        if (!choice) return;
        append = choice === "append";
      }
      const settings = await getSettings();
      if (!settings.model.url || !settings.model.model) throw new Error("请先配置生成模型。");
      const transcript = (await db.transcripts.where("episodeId").equals(episodeId).toArray()).sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!transcript) throw new Error("请先获取文字稿。");
      const { key: _key, ...modelConfig } = settings.model;
      await db.jobs.add(createJob({ kind, modelConfig, episodeId, resultId: transcript.id, inputRevision: transcript.revision, append }));
      await browser.runtime.sendMessage({ type: "enqueue" });
    } catch (cause) { onNotify(cause instanceof Error ? cause.message : String(cause)); }
    finally { busy = false; }
  }

  async function redoQuiz(wrongOnly: boolean) {
    if (!quiz) return;
    const answers = wrongOnly ? { ...quiz.answers } : {};
    if (wrongOnly) for (const q of quiz.questions) if (answers[q.id] !== q.answer) delete answers[q.id];
    await db.quizzes.update(quiz.id, { answers, updatedAt: Date.now() });
  }

  async function rate(value: 1 | 2 | 3 | 4) {
    if (!card || busy) return;
    busy = true;
    try { await reviewCard(card.id, value); flipped = false; reviewedCards += 1; }
    catch (cause) { onNotify(cause instanceof Error ? cause.message : String(cause)); }
    finally { busy = false; }
  }

  function onKey(event: KeyboardEvent) {
    if (kind !== "cards" || manageMode || !card || document.querySelector("dialog[open]")) return;
    if (["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes((event.target as HTMLElement)?.tagName)) return;
    if (event.code === "Space") { event.preventDefault(); flipped = !flipped; }
    else if (flipped && ["1", "2", "3", "4"].includes(event.key)) { event.preventDefault(); void rate(Number(event.key) as 1 | 2 | 3 | 4); }
  }

  async function saveCardEdit(item: StudyCard) {
    if (!editFront.trim() || !editBack.trim()) return;
    await db.cards.update(item.id, { front: editFront.trim(), back: editBack.trim() });
    editingCardId = "";
    onNotify("闪卡已更新。");
  }

  async function copyStudy() {
    const text = kind === "quiz"
      ? quiz?.questions.map(({ prompt, options, answer, explanation }) => `${prompt}\n${options.join(" / ")}\n答案：${options[answer]}\n${explanation}`).join("\n\n") || ""
      : cardsTsv(allDue ? dueCards : currentCards);
    try { await navigator.clipboard.writeText(text); onNotify("已复制到剪贴板。"); }
    catch (cause) { onNotify(cause instanceof Error ? cause.message : String(cause)); }
  }

  const exportAnki = (all: boolean) =>
    downloadFile(all ? "KeJi-Note-全部闪卡.tsv" : "KeJi-Note-本节闪卡.tsv", cardsTsv(all ? allCards : currentCards), "text/tab-separated-values;charset=utf-8");
</script>

<svelte:window onkeydown={onKey} />

<div class="study-page">
  <div class="toolbar" style="justify-content:space-between;margin-bottom:14px">
    <div class="toolbar">
      {#if onBack}<button class="secondary btn-sm" onclick={onBack}>{@html icon("back", 14)} 返回笔记库</button>{/if}
      <h2>{kind === "quiz" ? "随堂自测" : allDue && !episodeId ? "全库到期闪卡" : "记忆闪卡"}</h2>
    </div>
    <div class="toolbar">
      {#if episodeId}<button class="primary btn-sm" disabled={busy || !canGenerate || job?.state === "running" || job?.state === "queued"} onclick={generate}>{kind === "quiz" ? "生成 5–8 道题" : "生成 6–12 张卡"}</button>{/if}
      <button class="secondary btn-sm" disabled={kind === "quiz" ? !quiz?.questions.length : !scopedCards.length} onclick={copyStudy}>{@html icon("copy", 13)} 复制</button>
    </div>
  </div>

  {#if job && job.state !== "done"}
    <div class="job" role="status">
      <span>{job.stage}</span>
      {#if job.error}<span class="error">{job.error.replace(/^Error:\s*/i, "")}</span>{/if}
      {#if ["failed", "partial", "interrupted"].includes(job.state)}<div class="actions"><button class="ghost btn-sm" onclick={() => onRetry(job!)}>重试</button></div>{/if}
    </div>
  {/if}

  {#if episodeId && !canGenerate}
    <div class="checklist">
      <div class="check-item"><span>模型连接：{hasModel ? "已配置" : "未配置"}</span>{#if !hasModel && onGoSettings}<button class="ghost btn-sm" onclick={onGoSettings}>去配置模型</button>{/if}</div>
      <div class="check-item"><span>课程文字稿：{hasTranscript ? "已就绪" : "暂无文字稿"}</span>{#if !hasTranscript && onGoTranscript}<button class="ghost btn-sm" onclick={onGoTranscript}>去准备文字稿</button>{/if}</div>
    </div>
  {/if}

  {#if kind === "quiz"}
    {#if quiz}
      <div class="toolbar" style="justify-content:space-between">
        <p class="hint" style="margin:0">已作答 {answeredCount} / {quiz.questions.length} 题 · 正确 {correctCount}{answeredCount ? `（正确率 ${Math.round((correctCount / answeredCount) * 100)}%）` : ""}</p>
        <div class="toolbar">
          <button class="secondary btn-sm" disabled={!quiz.questions.some((q) => quiz.answers[q.id] !== undefined && quiz.answers[q.id] !== q.answer)} onclick={() => redoQuiz(true)}>重做错题</button>
          <button class="secondary btn-sm" disabled={!answeredCount} onclick={() => redoQuiz(false)}>全部重做</button>
        </div>
      </div>
      <div class="questions">
        {#each quiz.questions as question, index}
          {@const chosen = quiz.answers[question.id]}
          {@const answered = chosen !== undefined}
          <section class="question">
            <div class="toolbar" style="justify-content:space-between;align-items:flex-start">
              <h3>{index + 1}. {question.prompt}</h3>
              {#if question.start !== undefined}<button class="ghost btn-sm" onclick={() => onJump(question.start!)}>回看 {clock(question.start)}</button>{/if}
            </div>
            <div class="choices">
              {#each question.options as option, choice}
                <button disabled={answered} class:is-correct={answered && choice === question.answer} class:is-wrong={answered && chosen === choice && choice !== question.answer} onclick={() => answerQuestion(quiz.id, question.id, choice)}>
                  {String.fromCharCode(65 + choice)}. {option}
                </button>
              {/each}
            </div>
            {#if answered}<p class:correct={chosen === question.answer} class:incorrect={chosen !== question.answer} style="margin:10px 0 0">{chosen === question.answer ? "回答正确" : `正确答案：${String.fromCharCode(65 + question.answer)}`}。{question.explanation}</p>{/if}
          </section>
        {/each}
      </div>
    {:else}
      <div class="panel transcript-empty"><strong>还没有随堂自测题</strong><span class="hint">根据本节文字稿生成 5–8 道带时间戳溯源的单选题，检验理解盲区。</span></div>
    {/if}
  {:else}
    <div class="toolbar" style="justify-content:space-between">
      <div class="toolbar">
        {#if episodeId}<label class="check" for="all-due-check"><input id="all-due-check" name="all-due-check" type="checkbox" bind:checked={allDue} onchange={() => { reviewedCards = 0; practiceAhead = false; }} />全库到期队列</label>{/if}
        <div class="seg-tabs">
          <button class:active={!manageMode} onclick={() => (manageMode = false)}>复习 ({activeQueue.length})</button>
          <button class:active={manageMode} onclick={() => (manageMode = true)}>管理 ({scopedCards.length})</button>
        </div>
      </div>
      <div class="toolbar">
        {#if episodeId}<button class="secondary btn-sm" disabled={!currentCards.length} onclick={() => exportAnki(false)}>导出本节 TSV</button>{/if}
        <button class="secondary btn-sm" disabled={!allCards.length} onclick={() => exportAnki(true)}>导出全库 TSV</button>
      </div>
    </div>

    {#if manageMode}
      {#if scopedCards.length}
        <div class="list" style="margin-top:12px">
          {#each scopedCards as item (item.id)}
            <div class="library-row" style="align-items:flex-start;flex-direction:column;gap:8px">
              {#if editingCardId === item.id}
                <div class="fields" style="width:100%">
                  <input aria-label="正面问题" bind:value={editFront} />
                  <textarea rows="2" aria-label="背面答案" bind:value={editBack}></textarea>
                  <div class="actions"><button class="secondary btn-sm" onclick={() => (editingCardId = "")}>取消</button><button class="primary btn-sm" onclick={() => saveCardEdit(item)}>保存</button></div>
                </div>
              {:else}
                <div class="toolbar" style="width:100%;justify-content:space-between">
                  <strong>{item.front}</strong>
                  <div class="toolbar">
                    {#if item.start !== undefined}<button class="ghost btn-sm" onclick={() => onJump(item.start!, item.episodeId)}>{clock(item.start)}</button>{/if}
                    <button class="icon-btn" aria-label="编辑闪卡" onclick={() => { editingCardId = item.id; editFront = item.front; editBack = item.back; }}>{@html icon("edit", 14)}</button>
                    <button class="icon-btn danger" aria-label="删除闪卡" onclick={() => db.cards.update(item.id, { deleted: true }).then(() => onNotify("闪卡已删除。"))}>{@html icon("trash", 14)}</button>
                  </div>
                </div>
                <div class="hint">{item.back} · 下次复习：{item.dueAt <= Date.now() ? "已到期" : new Date(item.dueAt).toLocaleString("zh-CN")}</div>
              {/if}
            </div>
          {/each}
        </div>
      {:else}<p class="hint">当前范围还没有闪卡。</p>{/if}
    {:else if card}
      <div class="study-card">
        <div class="toolbar" style="justify-content:center">
          <span class="hint">{allDue ? episodeLabel(card.episodeId) || "全库复习" : "当前分集"} · 第 {(reviewedCards % activeQueue.length) + 1} / {activeQueue.length} 张</span>
          {#if card.start !== undefined}<button class="ghost btn-sm" onclick={() => onJump(card.start!, card.episodeId)}>回看 {clock(card.start)}</button>{/if}
        </div>
        <h2>{flipped ? card.back : card.front}</h2>
        {#if !flipped}
          <button class="primary" onclick={() => (flipped = true)}>显示答案（Space）</button>
        {:else}
          <div class="ratings">
            {#each grades as [grade, label]}
              <button class="secondary rating-btn" disabled={busy} onclick={() => rate(grade)}><span>{grade}. {label}</span><small>{intervals[grade] || ""}</small></button>
            {/each}
          </div>
        {/if}
      </div>
    {:else}
      <div class="panel transcript-empty">
        <strong>{scopedCards.length ? "本轮到期闪卡已全部复习" : "当前还没有记忆闪卡"}</strong>
        <span class="hint">{scopedCards.length ? `共 ${scopedCards.length} 张闪卡，下次最早到期：${new Date(nextDueAt).toLocaleString("zh-CN")}` : "基于 FSRS 间隔重复算法生成 6–12 张问答卡片，支持导出到 Anki。"}</span>
        {#if scopedCards.length}<button class="secondary btn-sm" onclick={() => { practiceAhead = true; reviewedCards = 0; flipped = false; }}>提前练习全部（{scopedCards.length} 张）</button>{/if}
      </div>
    {/if}
  {/if}
</div>
