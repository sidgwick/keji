<script lang="ts">
  import { onMount, tick } from "svelte";
  import { liveQuery } from "dexie";
  import { browser } from "wxt/browser";
  import { marked } from "marked";
  import DOMPurify from "dompurify";
  import { icon } from "./icons";
  import { addImage, noteZip } from "../lib/assets";
  import { cardsTsv } from "../lib/learn";
  import { mediaFile } from "../lib/media";
  import type { StreamTargetChunk } from "mediabunny";
  import { missingEpisodes } from "../lib/batch";
  import { chat } from "../lib/model";
  import { transcribe } from "../lib/asr";
  import { capture, importSnapshot, validateSnapshot } from "../lib/backup";
  import { authorization, syncWebdav } from "../lib/sync";
  import Study from "./Study.svelte";
  import Assistant from "./Assistant.svelte";
  import TranscriptionBar from "./TranscriptionBar.svelte";
  import { createJob, db, pruneWorkspaces, saveNote, type Asset, type Revision } from "../lib/db";
  import { BILIBILI_MATCHES, getEpisode, getPlatformTranscript, isBilibiliVideoUrl } from "../lib/bilibili";
  import { defaultSettings, getSettings, saveSettings } from "../lib/settings";
  import { clock, exportSubtitle, formatInlineTranscript, parseSubtitle, parseInlineTranscript, validateCues } from "../lib/subtitles";
  import type { Episode, Job, Note, NoteKind, Segment, Settings, StudyCard, Transcript, Workspace } from "../lib/types";

  type View = "episode" | "library" | "settings" | "due-cards";
  type EpisodeTab = "notes" | "transcript" | "assistant" | "quiz" | "cards";
  type Theme = "auto" | "light" | "dark";
  type ModalSpec = { title: string; body?: string; inputLabel?: string; inputValue?: string; actions: { value: string; label: string; kind?: "primary" | "secondary" | "danger-btn" }[] };

  const labels: Record<NoteKind, string> = { detailed: "详细笔记", summary: "精简总结", steps: "实操步骤", timeline: "时间线梳理", custom: "自定义笔记" };
  const descriptions: Record<NoteKind, string> = {
    detailed: "问题动机、层级原理、代码/寄存器与速查",
    summary: "一页速览：核心主旨、因果链与必记结论",
    steps: "前置条件、分步命令/代码与验证排错",
    timeline: "按课程推进串联阶段起止时间与转折脉络",
    custom: "按需定制：按你的要求自由组织笔记结构",
  };
  const sourceLabels: Record<Transcript["source"], string> = { platform: "平台字幕", asr: "语音转写", paste: "手动粘贴", file: "文件导入", edited: "已校对" };
  const markLabels: Record<NonNullable<Note["mark"]>, string> = { star: "重点", digest: "待消化", mastered: "已掌握" };
  const query = new URLSearchParams(location.search);
  const sidePanelMode = location.pathname.endsWith("/sidepanel.html") || query.get("mode") === "sidepanel";

  let view: View = (["episode", "library", "settings", "due-cards"].includes(query.get("view") || "") ? query.get("view") : "episode") as View;
  let episodeTab: EpisodeTab = (["notes", "transcript", "assistant", "quiz", "cards"].includes(query.get("tab") || "") ? query.get("tab") : "notes") as EpisodeTab;
  let fromLibrary = query.get("from") === "library";
  let settingsGroup: "model" | "asr" | "storage" = (["model", "asr", "storage"].includes(query.get("group") || "") ? query.get("group") : "model") as "model" | "asr" | "storage";
  let theme: Theme = "auto";
  let workspace: Workspace | undefined;
  let episode: Episode | undefined;
  let transcript: Transcript | undefined;
  let subtitleLanguages: { id: string; name: string }[] = [];
  let subtitleLanguage = "";
  let noteRevisions: Revision[] = [];
  let showRevisions = false;
  let allNotes: Note[] = [];
  let mediaAssets: Asset[] = [];
  let assetUrls: Record<string, string> = {};
  let allEpisodes: Episode[] = [];
  let jobs: Job[] = [];
  let syncConflicts: { id: string; baseline?: string; updatedAt: number }[] = [];
  let recoveryPoints: typeof syncConflicts = [];
  let selectedKind: NoteKind = (query.get("kind") && query.get("kind")! in labels ? query.get("kind") : "detailed") as NoteKind;
  let title = "", markdown = "", customPrompt = "", cueText = "", link = "";
  let draftSegments: Segment[] = [];
  let cueTextArea: HTMLTextAreaElement;
  let cueSearch = "", episodeSearch = "", search = "", modelFilter = "", markFilter = "";
  let cueReviewOnly = false, draftDirty = false, changeVideoOpen = false, episodePickerOpen = false, filtersOpen = false;
  let editingCueIndex = -1, editingRevision = 0;
  let editingCueValue = "", draftBaseId = "", editingNoteId = "", noteAnnotation = "";
  let draftBaseUpdatedAt = 0;
  let openTabs: { id?: number; title: string; url: string }[] = [];
  let episodeDrawer: HTMLElement;
  let libraryGroup: "course" | "time" = "course";
  let progressFilter: "all" | "done" | "active" | "incomplete" = "all";
  let settings: Settings = structuredClone(defaultSettings), savedSettings: Settings = structuredClone(defaultSettings);
  let allDueMode = view === "due-cards", busy = false, settingsLoaded = false, noteDirty = false, showPreview = true, splitTranscript = false, noteEditorOpen = false, editorOpen = false;
  let assistantTask: "ask" | "feynman" | "revise" = "ask";
  let allCards: StudyCard[] = [];
  let dueCardCount = 0;
  let authorizedOrigins: string[] = [];
  let asrDismissed = "";
  let message = query.get("error") || "";
  let saveTimer: ReturnType<typeof setTimeout> | undefined, transcriptSaveTimer: ReturnType<typeof setTimeout> | undefined, noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let previewElement: HTMLElement;
  let modalEl: HTMLDialogElement;
  let modalSpec: ModalSpec | null = null;
  let modalInput = "";
  let modalResolve: ((val: string | null) => void) | undefined;
  let wsSubscription: { unsubscribe(): void } | undefined;

  const isErrorText = (v: string) => /失败|错误|无效|没有|未|超|不能|冲突|中断|中止|请先|找不到|无法|请到/.test(v);
  const isNoteComplete = (n: Note) => !n.deleted && n.state === "done" && n.markdown.trim().length > 0;
  const formatBytes = (b: number) => b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`;
  const groupName = (n: Note, g = libraryGroup, eps = allEpisodes) =>
    g === "course" ? eps.find((e) => e.id === n.episodeId)?.courseTitle || "未知课程" : new Date(n.updatedAt).toLocaleDateString("zh-CN");

  $: { clearTimeout(noticeTimer); if (message && !isErrorText(message)) noticeTimer = setTimeout(() => (message = ""), 4500); }
  function renderMarkdown(text: string) {
    return DOMPurify.sanitize(String(marked.parse(
      text.replace(/asset:([0-9a-f-]{36})/g, (_, id) => assetUrls[id] || "")
        .replace(/`((?:\[\d+:\d{2}\]\s*)+)`/g, "$1")
        .replace(/(```[\s\S]*?```)|\[(\d+):(\d{2})\](?!\()/g, (_, code, m, s) => code || `[${m}:${s}](#time=${Number(m) * 60 + Number(s)})`),
    )));
  }
  $: rendered = renderMarkdown(markdown);
  $: headings = rendered ? [...new DOMParser().parseFromString(rendered, "text/html").body.querySelectorAll("h1,h2,h3")].map((el) => el.textContent?.trim() || "") : [];
  $: notes = allNotes.filter((n) => n.episodeId === episode?.id);
  $: currentNote = notes.find((n) => n.kind === selectedKind);
  $: asrJob = jobs.filter((j) => j.kind === "asr" && j.episodeId === episode?.id).at(-1);
  $: noteJob = jobs.filter((j) => j.kind === "note" && j.episodeId === episode?.id && (j.noteId === currentNote?.id || (!currentNote && !j.noteId))).at(-1);
  $: activeJobs = jobs.filter((j) => j.state === "queued" || j.state === "running");
  $: failedJobs = [...new Map(jobs.map((j) => [`${j.kind}:${j.episodeId}:${j.noteId || ""}`, j])).values()]
    .filter((j) => ["failed", "partial", "interrupted"].includes(j.state)).slice(-5).reverse();
  $: hasModel = !!(settings.model.url && settings.model.model);
  $: sourceText = draftSegments.map((s) => s.text).join("\n");
  $: reviewCount = draftSegments.filter((s) => !!s.review).length;
  $: visibleCues = draftSegments.map((seg, idx) => ({ seg, idx })).filter(({ seg }) =>
    (!cueReviewOnly || !!seg.review) && (!cueSearch.trim() || seg.text.toLowerCase().includes(cueSearch.trim().toLowerCase())));
  $: resolvedLanguage = subtitleLanguages.find((l) => l.id === subtitleLanguage)?.name || transcript?.language || "";
  $: currentDueCount = allCards.filter((c) => c.episodeId === episode?.id && c.dueAt <= Date.now()).length;
  $: completedIds = new Set(allNotes.filter(isNoteComplete).map((n) => n.episodeId));
  $: completedSeconds = allEpisodes.filter((e) => completedIds.has(e.id)).reduce((s, e) => s + e.duration, 0);
  $: savedEpisodeCount = new Set(allNotes.map((n) => n.episodeId)).size;
  $: mediaStats = mediaAssets.reduce((s, item) => { s.total += item.blob.size; if (item.mediaType) s[item.mediaType] += item.blob.size; return s; }, { total: 0, audio: 0, video: 0, clip: 0, combined: 0 });
  $: mediaEpisodeCount = new Set(mediaAssets.map((item) => item.episodeId).filter(Boolean)).size;
  $: settingsDirty = JSON.stringify(settings) !== JSON.stringify(savedSettings);
  $: filteredNotes = allNotes.filter((note) => {
    const ep = allEpisodes.find((item) => item.id === note.episodeId);
    const text = `${note.title} ${ep?.courseTitle ?? ""} ${ep?.title ?? ""} ${note.markdown}`;
    return text.toLowerCase().includes(search.toLowerCase()) && (!modelFilter || note.model === modelFilter) && (!markFilter || note.mark === markFilter) &&
      (progressFilter === "all" || (progressFilter === "done" && isNoteComplete(note)) || (progressFilter === "active" && ["queued", "running"].includes(note.state)) ||
      (progressFilter === "incomplete" && !isNoteComplete(note) && !["queued", "running"].includes(note.state)));
  });
  $: filteredCourses = [...new Set(filteredNotes.map((n) => groupName(n, libraryGroup, allEpisodes)))];

  const refreshOrigins = () => void browser.permissions.getAll().then(({ origins }) => (authorizedOrigins = origins || []));

  function applyTheme(next: Theme) {
    theme = next;
    try { localStorage.setItem("keji-note:theme", next); } catch {}
    const dark = next === "dark" || (next === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }

  function syncNoteFields(note: Note | undefined) {
    title = note?.title || episode?.title || "";
    markdown = note?.markdown || "";
    noteAnnotation = note?.note || "";
    customPrompt = note?.customPrompt || "";
    editingRevision = note?.revision || 0;
    editingNoteId = note?.id || "";
  }

  function watchWorkspace(wsId: string) {
    wsSubscription?.unsubscribe();
    if (!wsId) return;
    wsSubscription = liveQuery(() => db.workspaces.get(wsId)).subscribe((value) => { workspace = value; void loadEpisode(); });
  }

  onMount(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const onMq = () => { if (theme === "auto") applyTheme("auto"); };
    try {
      const saved = (localStorage.getItem("keji-note:theme") || localStorage.getItem("bbbnote:theme")) as Theme | null;
      applyTheme(saved && ["auto", "light", "dark"].includes(saved) ? saved : "auto");
    } catch { applyTheme("auto"); }
    mq.addEventListener("change", onMq);
    if (!sidePanelMode) void browser.tabs.getCurrent().then((t) => { if (t?.id) return browser.sidePanel.setOptions({ tabId: t.id, enabled: false }); }).catch(() => {});
    watchWorkspace(query.get("workspace") || "");
    const subs = [
      liveQuery(() => db.notes.toArray()).subscribe((value) => {
        const deleted = value.find((n) => n.id === editingNoteId && n.deleted);
        allNotes = value.filter((n) => !n.deleted);
        if (deleted) {
          if (noteDirty) message = "笔记已在其他窗口删除；未保存内容仍保留。";
          else { selectKind(deleted.kind, deleted.id); message = "笔记已在其他窗口删除。"; }
          return;
        }
        const synced = allNotes.find((n) => n.episodeId === episode?.id && n.kind === selectedKind);
        if (synced && !noteDirty && (synced.id !== editingNoteId || synced.revision !== editingRevision)) syncNoteFields(synced);
      }),
      liveQuery(() => db.cards.toArray()).subscribe((v) => { allCards = v.filter((c) => !c.deleted); dueCardCount = allCards.filter((c) => c.dueAt <= Date.now()).length; }),
      liveQuery(() => db.episodes.toArray()).subscribe((v) => (allEpisodes = v)),
      liveQuery(() => db.assets.toArray()).subscribe((v) => {
        Object.values(assetUrls).forEach(URL.revokeObjectURL);
        mediaAssets = v.filter((i) => !!i.mediaType);
        assetUrls = Object.fromEntries(v.filter((i) => !i.mediaType).map((i) => [i.id, URL.createObjectURL(i.blob)]));
      }),
      liveQuery(() => db.transcripts.toArray()).subscribe(() => void loadTranscript()),
      liveQuery(() => db.jobs.toArray()).subscribe((v) => (jobs = v.sort((a, b) => a.createdAt - b.createdAt))),
      liveQuery(() => db.sync.toArray()).subscribe((v) => {
        const sort = (p: string) => v.filter((i) => i.id.startsWith(p)).sort((a, b) => b.updatedAt - a.updatedAt);
        syncConflicts = sort("conflict:"); recoveryPoints = sort("restore:");
      }),
    ];
    void getSettings().then((v) => { settings = v; savedSettings = structuredClone(v); settingsLoaded = true; });
    refreshOrigins();
    void browser.tabs.query({ url: BILIBILI_MATCHES }).then((tabs) =>
      (openTabs = tabs.flatMap((t) => (t.id && t.title && isBilibiliVideoUrl(t.url) ? [{ id: t.id, title: t.title, url: t.url! }] : []))),
    );
    return () => {
      clearTimeout(noticeTimer); clearTimeout(saveTimer); clearTimeout(transcriptSaveTimer);
      mq.removeEventListener("change", onMq);
      wsSubscription?.unsubscribe();
      subs.forEach((s) => s.unsubscribe());
      Object.values(assetUrls).forEach(URL.revokeObjectURL);
    };
  });

  function openModal(spec: ModalSpec): Promise<string | null> {
    modalSpec = spec; modalInput = spec.inputValue || "";
    return new Promise((resolve) => { modalResolve = resolve; void tick().then(() => modalEl?.showModal()); });
  }
  function closeModal(value: string | null) { modalEl?.close(); modalResolve?.(value); modalResolve = undefined; modalSpec = null; }
  async function confirmAction(title: string, body: string, okLabel = "确定", danger = false) {
    return (await openModal({ title, body, actions: [{ value: "cancel", label: "取消", kind: "secondary" }, { value: "ok", label: okLabel, kind: danger ? "danger-btn" : "primary" }] })) === "ok";
  }

  function clampMenu(node: HTMLDetailsElement) {
    const adjust = () => {
      const panel = node.querySelector<HTMLElement>(".menu-panel");
      if (!panel) return;
      panel.style.left = ""; panel.style.right = "";
      if (!node.open) return;
      const box = node.getBoundingClientRect(), maxR = document.documentElement.clientWidth - 8;
      let rect = panel.getBoundingClientRect();
      if (rect.left < 8) {
        panel.style.left = "0"; panel.style.right = "auto"; rect = panel.getBoundingClientRect();
        if (rect.right > maxR) panel.style.left = `${Math.max(8, maxR - rect.width) - box.left}px`;
      } else if (rect.right > maxR) panel.style.right = `${box.right - maxR}px`;
    };
    node.addEventListener("toggle", adjust);
    return { destroy: () => node.removeEventListener("toggle", adjust) };
  }

  function autoHeight(node: HTMLTextAreaElement) {
    const fit = () => { node.style.height = "auto"; node.style.height = `${node.scrollHeight}px`; };
    fit(); node.addEventListener("input", fit);
    return { destroy: () => node.removeEventListener("input", fit) };
  }

  function enhancePreview(node: HTMLElement) {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a[href^="#time="]') as HTMLAnchorElement | null;
      if (a) { e.preventDefault(); void jumpAt(Number(a.hash.slice(6))); }
    };
    const addCopy = () => {
      for (const pre of node.querySelectorAll("pre")) {
        if (pre.querySelector(".code-copy")) continue;
        const btn = document.createElement("button");
        btn.type = "button"; btn.className = "code-copy"; btn.textContent = "复制";
        btn.onclick = () => void navigator.clipboard.writeText(pre.querySelector("code")?.textContent || pre.textContent || "").then(() => {
          btn.textContent = "已复制"; setTimeout(() => (btn.textContent = "复制"), 1600);
        });
        pre.appendChild(btn);
      }
    };
    addCopy(); node.addEventListener("click", onClick);
    return { update: () => void tick().then(addCopy), destroy: () => node.removeEventListener("click", onClick) };
  }

  async function loadEpisode() {
    const oldId = episode?.id;
    const next = workspace ? await db.episodes.get(workspace.episodeId) : undefined;
    if (oldId && next?.id !== oldId) await flushNote().catch(() => {});
    episode = next;
    if (oldId !== episode?.id) { draftDirty = false; subtitleLanguages = []; subtitleLanguage = ""; editingCueIndex = -1; cueSearch = ""; cueReviewOnly = false; }
    await loadTranscript();
    if (oldId !== episode?.id) { selectKind(selectedKind); if (episode) void fetchSubtitle(subtitleLanguage, !transcript, true); }
  }

  async function loadTranscript() {
    const versions = episode ? await db.transcripts.where("episodeId").equals(episode.id).toArray() : [];
    transcript = versions.sort((a, b) => b.updatedAt - a.updatedAt).find((v) => v.segments.length > 0);
    subtitleLanguage = transcript?.language || subtitleLanguage;
    if (draftDirty) return;
    draftSegments = transcript?.segments.map((s) => ({ ...s })) || [];
    draftBaseId = transcript?.id || ""; draftBaseUpdatedAt = transcript?.updatedAt || 0;
    if (transcript || !editorOpen) cueText = formatCueDraft(draftSegments);
  }

  function selectKind(kind: NoteKind, excludeId = "") {
    showRevisions = false; noteRevisions = []; selectedKind = kind; showPreview = true;
    syncNoteFields(allNotes.find((v) => v.episodeId === episode?.id && v.kind === kind && v.id !== excludeId));
    noteDirty = false;
  }

  function changed() {
    noteDirty = true;
    if (noteJob && ["queued", "running"].includes(noteJob.state)) void cancelJob(noteJob);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => { try { await writeCurrentNote("done"); noteDirty = false; } catch (e) { message = String(e); } }, 900);
  }

  async function flushNote(toast = "") {
    clearTimeout(saveTimer);
    if (!noteDirty && !toast) return true;
    await run(async () => { await writeCurrentNote("done"); noteDirty = false; if (toast) message = toast; });
    return !noteDirty;
  }

  const switchKind = async (kind: NoteKind) => { if (await flushNote()) selectKind(kind); };
  async function run(action: () => Promise<void>) {
    busy = true; message = "";
    try { await action(); } catch (e) { message = e instanceof Error ? e.message : String(e); } finally { busy = false; }
  }

  async function openWorkspaceInPlace(episodeId: string, kind?: NoteKind, tabId?: number) {
    if (kind) selectedKind = kind;
    if (workspace) {
      await db.workspaces.update(workspace.id, { episodeId, ...(tabId !== undefined ? { tabId } : {}) });
      workspace = await db.workspaces.get(workspace.id);
    } else {
      const created: Workspace = { id: crypto.randomUUID(), episodeId, ...(tabId ? { tabId } : {}), createdAt: Date.now() };
      await db.workspaces.put(created); void pruneWorkspaces();
      workspace = created; watchWorkspace(created.id);
      history.replaceState(null, "", `${location.pathname}?workspace=${created.id}`);
    }
    await loadEpisode();
  }

  async function openLink(tabId?: number) {
    if (busy || (workspace && (!(await flushNote()) || !(await flushTranscript())))) return;
    await run(async () => {
      const loaded = await getEpisode(link);
      await db.episodes.put(loaded);
      await openWorkspaceInPlace(loaded.id, undefined, tabId ?? (loaded.bvid === episode?.bvid ? workspace?.tabId : undefined));
      link = ""; changeVideoOpen = false; editorOpen = false; fromLibrary = false; view = "episode";
    });
  }

  function toggleEditor() { editorOpen = !editorOpen; if (editorOpen && !draftDirty) cueText = formatCueDraft(draftSegments); }

  function shortcut(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (episodePickerOpen) closeDrawer();
      else if (changeVideoOpen) { changeVideoOpen = false; document.querySelector<HTMLButtonElement>("#change-video-trigger")?.focus(); }
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.key === "s" && view === "episode" && episodeTab === "notes" && episode) {
      event.preventDefault(); if (noteDirty) void flushNote("笔记已保存。");
    } else if (event.key === "Enter" && view === "episode" && episodeTab === "assistant") {
      event.preventDefault(); document.querySelector<HTMLFormElement>("#assistant-form")?.requestSubmit();
    }
  }

  function openDrawer() {
    episodeSearch = ""; episodePickerOpen = !episodePickerOpen;
    void tick().then(() => episodeDrawer?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" }));
  }
  function closeDrawer() { episodePickerOpen = false; episodeSearch = ""; document.querySelector<HTMLButtonElement>('[aria-controls="episode-list"]')?.focus(); }
  async function selectPage(page: number) { if (episode && workspace) { link = `https://www.bilibili.com/video/${episode.bvid}?p=${page}`; await openLink(); } }

  async function saveTranscript(source: Transcript["source"], segments: Segment[], validate = false) {
    if (!episode) return;
    clearTimeout(transcriptSaveTimer);
    await run(async () => {
      if (validate && segments.every((i) => i.start !== undefined && i.end !== undefined)) validateCues(segments, episode!.duration);
      const current = draftBaseId ? await db.transcripts.get(draftBaseId) : undefined;
      if (source === "edited" && (current?.updatedAt || 0) !== draftBaseUpdatedAt) throw new Error("字幕源已更新，请重新载入后校对。");
      const now = Date.now();
      const saved: Transcript = {
        id: crypto.randomUUID(), episodeId: episode!.id, source, language: source === "platform" ? subtitleLanguage : transcript?.language,
        segments, revision: (transcript?.revision || 0) + 1, createdAt: now, updatedAt: now,
      };
      await db.transcripts.put(saved);
      transcript = saved; draftBaseId = saved.id; draftBaseUpdatedAt = now;
      draftSegments = segments.map((s) => ({ ...s })); cueText = formatCueDraft(segments); draftDirty = false;
      message = "文字稿已保存。";
    });
  }

  async function flushTranscript() { if (draftDirty) await saveTranscript("edited", draftSegments); return !draftDirty; }

  function commitCueEdit(idx: number, clearReview = false) {
    draftSegments = draftSegments.map((s, i) => {
      if (i !== idx) return s;
      const updated: Segment = { ...s, text: editingCueIndex === idx ? editingCueValue.trim() || s.text : s.text };
      if (clearReview) delete updated.review;
      return updated;
    });
    editingCueIndex = -1; draftDirty = true;
    clearTimeout(transcriptSaveTimer);
    transcriptSaveTimer = setTimeout(() => void saveTranscript("edited", draftSegments), 700);
  }

  const formatCueDraft = (segments: Segment[]) =>
    segments.length && segments.every((i) => i.start !== undefined && i.end !== undefined && i.end > i.start && i.text.trim())
      ? exportSubtitle(segments.map(({ start, end, text }) => ({ start, end, text })), "srt")
      : formatInlineTranscript(segments);

  async function saveCueDraft() {
    try {
      const trimmed = cueText.trim();
      if (!trimmed) throw new Error("请输入文字稿内容。");
      const wasEmpty = !transcript;
      const hasSubtitles = (draftSegments.length > 0 && draftSegments.every((i) => i.start !== undefined && i.end !== undefined)) || /(^|\n)\s*\d+\s*\n\d{1,2}:|^WEBVTT|-->/m.test(trimmed);
      const cues = hasSubtitles ? parseSubtitle(trimmed) : parseInlineTranscript(trimmed, draftSegments);
      const timed = cues.every((i) => i.start !== undefined && i.end !== undefined);
      if (timed) validateCues(cues, episode!.duration);
      draftSegments = timed ? cues.map(({ start, end, text }) => ({ start, end, text })) : cues;
      draftDirty = true;
      await saveTranscript("edited", draftSegments, timed);
      if (wasEmpty) editorOpen = false;
    } catch (err) { message = err instanceof Error ? err.message : String(err); }
  }

  function replayCueText() {
    try {
      const index = Math.max(0, (cueText.slice(0, cueTextArea.selectionStart).match(/-->/g)?.length || 1) - 1);
      const cue = parseSubtitle(cueText)[index];
      if (cue?.start !== undefined) void jumpAt(cue.start);
    } catch (err) { message = err instanceof Error ? err.message : String(err); }
  }

  function download(name: string, body: string | Blob, type: string) {
    const url = URL.createObjectURL(body instanceof Blob ? body : new Blob([body], { type }));
    const a = document.createElement("a"); a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function pasteImage(event: ClipboardEvent) {
    const file = event.clipboardData?.files[0];
    if (!file || !file.type.startsWith("image/")) return;
    event.preventDefault();
    await run(async () => { markdown += `\n![图片](asset:${await addImage(file)})\n`; changed(); });
  }

  function saveMedia(kind: "audio" | "video" | "combined") {
    if (!episode) return;
    void run(async () => {
      const ext = kind === "audio" ? "m4a" : "mp4", name = `${episode!.title}.${ext}`, type = kind === "audio" ? "audio/mp4" : "video/mp4";
      const picker = (window as unknown as { showSaveFilePicker?: (o: unknown) => Promise<FileSystemFileHandle> }).showSaveFilePicker;
      if (!picker) { const blob = await mediaFile(episode!, kind); if (blob) download(name, blob, type); return; }
      const writable = await (await picker({ suggestedName: name, types: [{ description: ext, accept: { [type]: [`.${ext}`] } }] })).createWritable();
      const stream = new WritableStream<StreamTargetChunk>({ write: (c) => writable.write(c), close: () => writable.close(), abort: (r) => writable.abort(r) });
      try { await mediaFile(episode!, kind, stream); message = `已保存 ${name}`; } catch (e) { await writable.abort(); throw e; }
    });
  }

  const exportCurrentZip = () => run(async () => {
    const note = noteDirty || !currentNote ? await writeCurrentNote("done") : currentNote;
    download(`${note.title}.zip`, await noteZip(note), "application/zip");
  });

  function exportCues(format: "srt" | "vtt") {
    if (!episode || !transcript) return;
    void run(async () => {
      validateCues(transcript!.segments, episode!.duration);
      download(`${episode!.bvid}-p${episode!.page}.${format}`, exportSubtitle(transcript!.segments, format), `text/${format};charset=utf-8`);
    });
  }

  const findBilibiliTab = async (bvid: string) => (await browser.tabs.query({ url: BILIBILI_MATCHES })).find((t) => t.url?.includes(bvid));

  async function matchedBilibiliTab(ep: Episode) {
    try {
      const tab = workspace?.tabId ? await browser.tabs.get(workspace.tabId) : await findBilibiliTab(ep.bvid);
      const cur = tab?.url ? new URL(tab.url) : undefined, target = new URL(ep.url);
      if (tab?.id && (cur?.pathname === target.pathname || cur?.searchParams.get("bvid") === ep.bvid) && Number(cur?.searchParams.get("p") || 1) === ep.page) return tab.id;
    } catch {}
    return undefined;
  }

  async function syncBilibiliTime(): Promise<number | undefined> {
    const tabId = episode && (await matchedBilibiliTab(episode));
    if (!tabId) return undefined;
    try { const res = (await browser.tabs.sendMessage(tabId, { type: "time" })) as { time?: number } | undefined; return typeof res?.time === "number" ? res.time : undefined; }
    catch { return undefined; }
  }

  async function jumpAt(seconds: number, episodeId = episode?.id) {
    const targetEp = episodeId ? await db.episodes.get(episodeId) : episode;
    if (!targetEp || !Number.isFinite(seconds) || seconds < 0 || seconds > targetEp.duration) return;
    const tabId = await matchedBilibiliTab(targetEp);
    if (tabId) { await browser.tabs.sendMessage(tabId, { type: "seek", seconds }); await browser.tabs.update(tabId, { active: true }); return; }
    const target = new URL(targetEp.url); target.searchParams.set("t", String(Math.floor(seconds)));
    await browser.tabs.create({ url: target.href });
  }

  function openDueCards() { if (!dueCardCount) { message = "笔记库中目前没有到期闪卡。"; return; } allDueMode = true; view = "due-cards"; }

  async function fetchSubtitle(language = subtitleLanguage, save = true, silent = false) {
    if (!episode || (!silent && !(await flushTranscript()))) return;
    const task = async () => {
      const result = await getPlatformTranscript(episode!, language);
      if (!result) { if (save && !silent) message = "平台未提供字幕；可转写完整音轨，或粘贴／导入文字稿。"; return; }
      subtitleLanguages = result.languages; subtitleLanguage = result.language;
      if (!save) return;
      const now = Date.now();
      await db.transcripts.put({ id: crypto.randomUUID(), episodeId: episode!.id, source: "platform", language: result.language, segments: result.segments, revision: (transcript?.revision || 0) + 1, createdAt: now, updatedAt: now });
      if (!silent) message = `已获取 ${result.segments.length} 条字幕。`;
    };
    await (silent ? task().catch(() => {}) : run(task));
  }

  async function startAsr() {
    if (!episode) return;
    await run(async () => {
      if (!settings.asr.url || !settings.asr.model) throw new Error("请先在设置中填写 ASR 服务。");
      const { key: _key, ...asrConfig } = settings.asr;
      const completed = jobs.findLast((j) => j.kind === "asr" && j.episodeId === episode!.id && j.state === "done" && JSON.stringify(j.asrConfig) === JSON.stringify(asrConfig));
      if (completed?.resultId && (await db.transcripts.get(completed.resultId))) { message = "该分集已有相同 ASR 配置的转写结果。"; return; }
      await db.jobs.add(createJob({ kind: "asr", asrConfig, episodeId: episode!.id }));
      await browser.runtime.sendMessage({ type: "enqueue" });
    });
  }

  async function retryJob(job: Job) {
    const patch: Partial<Job> = { state: "queued", stage: "排队中", error: undefined };
    if (job.kind === "note") { const { key: _key, ...modelConfig } = settings.model; patch.modelConfig = modelConfig; }
    await db.jobs.update(job.id, patch);
    if (job.noteId) await db.notes.update(job.noteId, { state: "queued", updatedAt: Date.now() });
    await browser.runtime.sendMessage({ type: "enqueue" });
  }

  async function cancelJob(job: Job) {
    if (job.kind === "asr" && job.state === "running") {
      await db.jobs.update(job.id, { phase: "正在停止", percent: undefined, stage: "正在识别最后一段音频…", error: undefined });
      await browser.runtime.sendMessage({ type: "cancel", id: job.id });
      return;
    }
    await db.jobs.update(job.id, { state: "cancelled", stage: job.kind === "asr" ? "已停止转写" : "已取消" });
    if (job.noteId) await db.notes.update(job.noteId, { state: "cancelled", updatedAt: Date.now() });
    await browser.runtime.sendMessage({ type: "cancel", id: job.id });
  }

  async function importText(file: File | undefined) {
    if (!file) return;
    const text = await file.text();
    if (!text.trim()) { message = "文件为空。"; return; }
    await saveTranscript("file", /\.(srt|vtt)$/i.test(file.name) ? parseSubtitle(text) : [{ text }]);
  }

  async function writeCurrentNote(state: Note["state"]): Promise<Note> {
    if (!episode) throw new Error("当前没有分集。");
    const previous = currentNote;
    const note: Note = {
      ...(previous || {}), id: editingNoteId || previous?.id || crypto.randomUUID(), episodeId: episode.id, kind: selectedKind,
      title: title.trim() || episode.title, markdown, note: noteAnnotation, customPrompt: selectedKind === "custom" ? customPrompt : undefined,
      transcriptId: transcript?.id, sourceRevision: transcript?.revision, state, revision: editingRevision, updatedAt: Date.now(),
    };
    const saved = await saveNote(note, editingRevision);
    editingRevision = saved.revision; editingNoteId = saved.id;
    return saved;
  }

  async function setMark(mark: Note["mark"]) {
    if (!(await flushNote()) || !currentNote) return;
    const saved = await saveNote({ ...currentNote, mark: currentNote.mark === mark ? undefined : mark }, currentNote.revision);
    if (editingNoteId === saved.id) editingRevision = saved.revision;
  }

  async function queueNote(mediaOnly = false) {
    if (!(await flushTranscript())) return;
    await run(async () => {
      if (!hasModel) throw new Error("请先配置生成模型。");
      if (mediaOnly) { if (settings.model.mode === "text") throw new Error("当前模型为「仅文本」模式，请到设置中切换支持图片或视频的能力。"); }
      else {
        if (!transcript && settings.model.mode !== "omni") throw new Error("请先获取或导入文字稿。");
        if (selectedKind === "custom" && !customPrompt.trim()) throw new Error("请先填写自定义要求。");
      }
      const note = await writeCurrentNote("queued");
      const { key: _key, ...modelConfig } = settings.model;
      await db.jobs.add(createJob({ kind: "note", modelConfig, episodeId: episode!.id, noteId: note.id, inputRevision: note.revision, mediaOnly }));
      await browser.runtime.sendMessage({ type: "enqueue" });
    });
  }

  async function queueMissingNotes() {
    if (!episode || !(await flushNote()) || !(await flushTranscript())) return;
    await run(async () => {
      if (!hasModel) throw new Error("请先配置生成模型。");
      if (selectedKind === "custom" && !customPrompt.trim()) throw new Error("请先填写自定义要求。");
      const course = episode!;
      const targets = missingEpisodes(course, await db.notes.toArray(), await db.jobs.toArray());
      if (!targets.length) { message = "没有待生成的小节。"; return; }
      if (!(await confirmAction(`批量生成「${labels[selectedKind]}」`, `将为 ${targets.length} 个尚未完成的小节排队生成「${labels[selectedKind]}」，可能产生模型调用费用。\n\n注意：无平台字幕且未预先转写的小节将自动跳过${settings.model.mode === "omni" ? "（全模态模式除外）" : ""}。`, `开始排队（${targets.length} 节）`))) return;
      const transcripts: Transcript[] = [], queuedNotes: Note[] = [], queued: Job[] = [], failed: string[] = [];
      let unavailable = 0;
      const { key: _key, ...modelConfig } = settings.model;
      for (const target of targets) {
        message = `正在检测第 ${target.page}/${course.pages.length} 节字幕…`;
        try {
          const versions = await db.transcripts.where("episodeId").equals(target.id).toArray();
          let source = versions.sort((a, b) => b.updatedAt - a.updatedAt).find((item) => item.segments.length);
          if (!source) {
            const captions = await getPlatformTranscript(target);
            if (captions?.segments.length) {
              const now = Date.now();
              source = { id: crypto.randomUUID(), episodeId: target.id, source: "platform", language: captions.language, segments: captions.segments, revision: Math.max(0, ...versions.map((i) => i.revision)) + 1, createdAt: now, updatedAt: now };
              transcripts.push(source);
            }
          }
          if (!source && settings.model.mode !== "omni") { unavailable++; continue; }
          const now = Date.now();
          const note: Note = { id: crypto.randomUUID(), episodeId: target.id, kind: selectedKind, title: target.title, markdown: "", customPrompt: selectedKind === "custom" ? customPrompt : undefined, transcriptId: source?.id, sourceRevision: source?.revision, state: "queued", revision: 1, updatedAt: now };
          queuedNotes.push(note);
          queued.push(createJob({ kind: "note", modelConfig, episodeId: target.id, noteId: note.id, inputRevision: note.revision, createdAt: now, updatedAt: now }));
        } catch (err) { failed.push(`${target.page}：${err instanceof Error ? err.message : String(err)}`); }
      }
      await db.transaction("rw", db.episodes, db.transcripts, db.notes, db.jobs, async () => {
        await db.episodes.bulkPut(targets);
        if (transcripts.length) await db.transcripts.bulkPut(transcripts);
        if (queuedNotes.length) await db.notes.bulkAdd(queuedNotes);
        if (queued.length) await db.jobs.bulkAdd(queued);
      });
      if (queued.length) await browser.runtime.sendMessage({ type: "enqueue" });
      message = `已排队 ${queued.length} 节${unavailable ? `；${unavailable} 节没有可用文字稿，已跳过` : ""}${failed.length ? `；读取失败：${failed.slice(0, 3).join("、")}` : ""}`;
    });
  }

  const loadRevisions = async (noteId: string) =>
    (noteRevisions = (await db.revisions.where("noteId").equals(noteId).toArray()).sort((a, b) => b.createdAt - a.createdAt));

  async function replaceNote(noteId: string, patch: Partial<Note>, status: string) {
    const latest = await db.notes.get(noteId);
    if (!latest) throw new Error("目标笔记不存在。");
    const saved = await saveNote({ ...latest, ...patch }, latest.revision);
    selectKind(saved.kind); message = status; return saved;
  }

  async function toggleRevisions() { showRevisions = !showRevisions; if (showRevisions && currentNote) await loadRevisions(currentNote.id); }

  async function restoreRevision(revision: Revision) {
    if (!(await flushNote())) return;
    await run(async () => {
      const restored = await replaceNote(revision.noteId, { title: revision.title, markdown: revision.markdown }, "已恢复旧版本；恢复前的正文已保存为修订。");
      await loadRevisions(restored.id); showRevisions = true;
    });
  }

  async function applyCandidate(job: Job) {
    if (!job.output || !job.noteId) return;
    await run(async () => { await replaceNote(job.noteId!, { markdown: job.output!, state: "done" }, "候选内容已应用，原笔记已保留为恢复版本。"); await db.jobs.update(job.id, { output: undefined }); });
  }

  async function confirmSettingsLeave() {
    if (!settingsDirty) return true;
    if (await confirmAction("有未保存的设置", "离开设置页不会保存当前修改。确定要离开吗？", "放弃修改并离开", true)) {
      settings = structuredClone(savedSettings); return true;
    }
    return false;
  }

  async function navigate(target: View) {
    if (view === target) return;
    if (view === "settings" && !(await confirmSettingsLeave())) return;
    message = ""; if (target !== "episode") fromLibrary = false; view = target;
  }

  async function checkSettingsPermission(persist = true, service?: "model" | "asr" | "webdav") {
    await saveSettings(settings, persist, service);
    if (persist) savedSettings = structuredClone(settings);
    refreshOrigins();
  }

  const persistSettings = () => run(async () => {
    message = "正在保存设置；如浏览器询问域名访问权限，请点击“允许”。";
    await checkSettingsPermission(true); message = "设置已保存。";
  });

  const testModel = () => run(async () => {
    await checkSettingsPermission(false, "model");
    await chat(settings.model, "只回答 OK。", "连接测试", AbortSignal.timeout(15000));
    message = "文本模型连接成功。此测试未验证图片、视频或音频能力。";
  });

  const testAsr = () => run(async () => {
    await checkSettingsPermission(false, "asr");
    await transcribe({ start: 0, end: 1, from: 0, index: 0, total: 1, padPrev: false, padNext: false, pcm: new Float32Array(16000) }, settings.asr, AbortSignal.timeout(15000));
    message = "ASR 音频请求已成功返回。静音样本不验证识别准确率或时间对齐质量。";
  });

  const testWebdav = () => run(async () => {
    await checkSettingsPermission(false, "webdav");
    const res = await fetch(settings.webdav.url, { method: "HEAD", headers: { Authorization: authorization(settings.webdav) } });
    if (!res.ok && res.status !== 404) throw new Error(`WebDAV 连接失败：HTTP ${res.status}`);
    message = "WebDAV 路径可访问。此测试未验证条件写入；首次同步会进一步检查 ETag。";
  });

  async function restoreSnapshot(snapshot: string) {
    if (!(await confirmAction("恢复快照", "将使用选定快照替换本机学习数据；替换前会自动生成一份本机恢复点。", "确认替换", true))) return;
    await run(async () => { await importSnapshot(validateSnapshot(JSON.parse(snapshot)), true); message = "快照已恢复；替换前的本机数据已保留为恢复点。"; });
  }

  async function restoreLatestRevision() {
    if (!(await confirmAction("恢复最近被覆盖的笔记", "将恢复最近一次被修改或覆盖的笔记正文，当前正文会保留为修订历史。", "恢复"))) return;
    await run(async () => {
      const revision = await db.revisions.orderBy("createdAt").last();
      const note = revision && await db.notes.get(revision.noteId);
      if (!revision || !note || note.deleted) throw new Error("没有可恢复的笔记版本。");
      if (noteDirty && editingNoteId === note.id) throw new Error("请先保存当前编辑，再恢复这篇笔记。");
      await saveNote({ ...note, title: revision.title, markdown: revision.markdown }, note.revision);
      message = "已恢复最近覆盖的笔记；原内容已保留为修订。";
    });
  }

  const exportBackup = () => run(async () => download(`KeJi-Note-备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await capture()), "application/json;charset=utf-8"));

  async function importBackup(file: File | undefined) {
    if (!file) return;
    await run(async () => {
      if (file.size > 200_000_000) throw new Error("备份超过 200 MB，无法导入。");
      await importSnapshot(validateSnapshot(JSON.parse(await file.text())));
      message = "备份已按更新时间合并导入；导入前状态已保存为恢复点。";
    });
  }

  const syncNow = (dir: "both" | "pull" | "upload") => run(async () => { await checkSettingsPermission(false, "webdav"); message = await syncWebdav(settings.webdav, dir); });

  async function clearMediaCache() {
    if (!(await confirmAction("清理媒体缓存", `将删除 ${formatBytes(mediaStats.total)} 的音视频与关键帧缓存；文字稿、笔记、批注和图片均不会删除。`, "确认清理", true))) return;
    await run(async () => { await db.assets.filter((item) => !!item.mediaType).delete(); message = "媒体缓存已清理。"; });
  }

  async function openLibraryNote(note: Note) {
    if (!(await flushNote()) || !(await flushTranscript())) return;
    const found = await db.episodes.get(note.episodeId);
    if (!found) return;
    fromLibrary = true; episodeTab = "notes"; view = "episode";
    await openWorkspaceInPlace(found.id, note.kind);
  }

  async function renameLibraryNote(note: Note) {
    const ans = await openModal({ title: "重命名笔记", inputLabel: "笔记标题", inputValue: note.title, actions: [{ value: "cancel", label: "取消", kind: "secondary" }, { value: "ok", label: "保存", kind: "primary" }] });
    const name = modalInput.trim();
    if (ans !== "ok" || !name || name === note.title) return;
    await run(async () => { await saveNote({ ...note, title: name }, note.revision); message = "笔记标题已更新。"; });
  }

  async function deleteLibraryNote(note: Note) {
    if (!(await confirmAction("删除笔记", `确定删除“${note.title}”？删除后可通过备份恢复。`, "删除", true))) return;
    await run(async () => {
      await saveNote({ ...note, deleted: true }, note.revision);
      if (editingNoteId === note.id) selectKind(note.kind, note.id);
      message = "笔记已删除。";
    });
  }

  async function confirmCardsMode(): Promise<"append" | "replace" | null> {
    const ans = await openModal({
      title: "重新生成闪卡", body: "本节已有闪卡与学习进度。你可以保留旧卡片并在后面追加新卡，或覆盖清空旧进度。",
      actions: [{ value: "cancel", label: "取消", kind: "secondary" }, { value: "replace", label: "覆盖清空旧进度", kind: "danger-btn" }, { value: "append", label: "追加新卡（推荐）", kind: "primary" }],
    });
    return ans === "append" || ans === "replace" ? ans : null;
  }

  function buildQuery() {
    const p = new URLSearchParams();
    if (workspace) {
      p.set("workspace", workspace.id);
      p.set("kind", selectedKind);
      p.set("tab", episodeTab);
      if (fromLibrary) p.set("from", "library");
    }
    if (view !== "episode") p.set("view", view);
    if (view === "settings") p.set("group", settingsGroup);
    const s = p.toString();
    return s ? `?${s}` : "";
  }

  async function expand() {
    if (noteDirty && !(await flushNote())) return;
    if (draftDirty && !(await flushTranscript())) return;
    await run(async () => {
      await browser.runtime.sendMessage({ type: "openWorkspace", query: buildQuery() });
      window.close();
    });
  }

  async function openSidePanel() {
    const tabId = workspace?.tabId || (episode && (await findBilibiliTab(episode.bvid))?.id);
    if (!episode || !workspace || !tabId) { message = episode ? "请在浏览器打开对应 Bilibili 视频标签页后再打开侧边栏。" : "请先载入 Bilibili 视频。"; return; }
    const opening = browser.sidePanel.setOptions({ tabId, path: `sidepanel.html${buildQuery()}`, enabled: true });
    const opened = browser.sidePanel.open({ tabId });
    void browser.tabs.update(tabId, { active: true });
    await run(async () => (await opening, await opened));
  }
</script>

<svelte:head><title>KeJi Note · 学习工作区</title></svelte:head>
<svelte:window
  onkeydown={shortcut}
  onclick={(event) => {
    const target = event.target as HTMLElement;
    for (const open of document.querySelectorAll("details.menu[open]"))
      if (!open.contains(target) || target.closest(".menu-panel a, .menu-panel button, .menu-panel input[type='file']")) open.removeAttribute("open");
    if (episodePickerOpen && !episodeDrawer?.contains(target) && !target.closest('[aria-controls="episode-list"]')) closeDrawer();
  }}
  onbeforeunload={(event) => { if (settingsDirty) { event.preventDefault(); event.returnValue = ""; } }}
/>

<dialog bind:this={modalEl} class="modal" onclose={() => { if (modalResolve) { modalResolve(null); modalResolve = undefined; modalSpec = null; } }}>
  {#if modalSpec}
    <h2>{modalSpec.title}</h2>
    {#if modalSpec.body}<p class="modal-body">{modalSpec.body}</p>{/if}
    {#if modalSpec.inputLabel}<div class="fields" style="margin:12px 0 16px"><label for="modal-input">{modalSpec.inputLabel}<input id="modal-input" name="modal-input" bind:value={modalInput} /></label></div>{/if}
    <div class="actions">{#each modalSpec.actions as act}<button type="button" class={act.kind || "secondary"} onclick={() => closeModal(act.value)}>{act.label}</button>{/each}</div>
  {/if}
</dialog>

<div class="shell" class:sidepanel={sidePanelMode}>
  <aside>
    <div class="brand"><img class="mark" src="/icon/48.png" alt="" /><span><strong>KeJi Note</strong><small>课记 · 让知识留下来</small></span></div>
    <nav aria-label="主导航">
      <button class="nav-btn" class:active={view === "episode"} onclick={() => navigate("episode")}>{@html icon("note")} 当前课程</button>
      <button class="nav-btn" class:active={view === "library" || view === "due-cards"} onclick={() => navigate("library")}>{@html icon("toc")} 笔记库</button>
      <button class="nav-btn nav-spacer" class:active={view === "settings"} onclick={() => navigate("settings")}>{@html icon("settings")} 设置</button>
    </nav>
    <small class="sidebar-note">数据与笔记仅存本机</small>
  </aside>

  <div class="main">
    <header>
      <div class="header-left">
        {#if view === "episode" && fromLibrary && episode}
          <button class="ghost btn-sm" onclick={() => { fromLibrary = false; view = "library"; }}>{@html icon("back", 14)} 笔记库</button>
        {/if}
        <span class="header-title">
          {view === "settings" ? "设置" : view === "library" ? "笔记库" : view === "due-cards" ? "全库闪卡复习" : episode ? (episode.pages.length > 1 ? `第 ${episode.page}/${episode.pages.length} 讲` : episode.title) : "当前课程"}
        </span>
      </div>
      <div class="toolbar">
        {#if activeJobs.length || failedJobs.length}
          <details class="menu" use:clampMenu>
            <summary class="ghost btn-sm" aria-label="后台任务队列">
              {@html icon("tasks", 14)} 任务 {#if activeJobs.length}<span class="badge-count">{activeJobs.length}</span>{/if}
            </summary>
            <div class="menu-panel" style="min-width:250px">
              {#each [...activeJobs, ...failedJobs] as j (j.id)}
                {@const ep = allEpisodes.find((e) => e.id === j.episodeId)}
                <div class="task-row">
                  <div class="task-row-head">
                    <strong>{ep ? `P${ep.page} · ${ep.title}` : j.kind}</strong>
                    {#if ["queued", "running"].includes(j.state)}<button class="ghost btn-sm danger" onclick={() => cancelJob(j)}>取消</button>
                    {:else}<button class="ghost btn-sm" onclick={() => retryJob(j)}>重试</button>{/if}
                  </div>
                  <span class="hint">{j.stage}</span>
                </div>
              {/each}
            </div>
          </details>
        {/if}
        <button class="icon-btn" aria-label="切换明暗主题" title={`主题：${theme === "auto" ? "跟随系统" : theme === "dark" ? "深色" : "浅色"}`} onclick={() => applyTheme(theme === "auto" ? "dark" : theme === "dark" ? "light" : "auto")}>
          {@html icon(theme === "dark" ? "sun" : "moon", 15)}
        </button>
        <button class="ghost btn-sm" disabled={!sidePanelMode && !episode} title={!sidePanelMode && !episode ? "请先载入 B 站视频再打开侧边栏" : undefined} onclick={async () => { if (view === "settings" && settingsDirty && !(await confirmSettingsLeave())) return; void (sidePanelMode ? expand() : openSidePanel()); }}>
          {@html icon(sidePanelMode ? "expand" : "sidebar", 14)} {sidePanelMode ? "全屏" : "侧边栏"}
        </button>
      </div>
    </header>

    <main>
      {#if message}
        <div class="notice" class:notice-error={isErrorText(message)} role={isErrorText(message) ? "alert" : "status"}>
          <span>{message}</span>
          <button class="icon-btn" aria-label="关闭提示" onclick={() => (message = "")}>{@html icon("close", 14)}</button>
        </div>
      {/if}

      {#if view === "episode" && !episode}
        <div class="page-wrap">
          {#if settingsLoaded && !hasModel}
            <aside class="onboarding" role="note">
              <div><strong>尚未配置笔记模型连接</strong><span>先填写模型 API 地址和模型名称，即可开始整理课程笔记。</span></div>
              <button class="secondary btn-sm" onclick={() => navigate("settings")}>去配置模型 →</button>
            </aside>
          {/if}
          <section class="empty">
            <h2>从一段 B 站课程开始</h2>
            <p class="hint">生成带时间戳、关键帧画面、随堂自测与记忆闪卡的结构化笔记。</p>
            <ol class="steps" aria-label="生成笔记的步骤">
              <li><span>01</span>载入视频</li>
              <li><span>02</span>{settings.model.mode === "omni" ? "准备素材" : "准备文字稿"}</li>
              <li><span>03</span>生成笔记</li>
            </ol>
            <form onsubmit={(e) => { e.preventDefault(); void openLink(); }}>
              <label for="video-url" style="font-weight:600">B 站视频链接</label>
              <div class="toolbar">
                <input id="video-url" name="video-url" type="url" bind:value={link} placeholder="粘贴 B 站视频链接…" required />
                <button class="primary btn-lg" disabled={busy || !link.trim()}>{busy ? "正在载入…" : "载入视频"}</button>
              </div>
              <small class="hint">也可在 B 站播放页点击浏览器工具栏「KeJi Note」图标自动载入。</small>
            </form>
            {#if openTabs.length}
              <div class="toolbar open-tabs-bar">
                <span class="hint">已打开的 B 站视频，点击直接载入：</span>
                {#each openTabs as tab}<button class="open-tab-chip" title={tab.url} onclick={() => { link = tab.url; void openLink(tab.id); }}>{tab.title}</button>{/each}
              </div>
            {/if}
          </section>
          {#if allNotes.length}
            <div class="toolbar" style="justify-content:space-between;margin-top:28px">
              <h2>最近学习</h2>
              <button class="ghost btn-sm" onclick={() => navigate("library")}>进入笔记库 →</button>
            </div>
            <div class="list" style="margin-top:10px">
              {#each [...allNotes].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5) as recent}
                {@const ep = allEpisodes.find((e) => e.id === recent.episodeId)}
                <div class="library-row">
                  <button onclick={() => openLibraryNote(recent)}>
                    <span><strong>{recent.title}</strong><small>{ep ? `${ep.courseTitle} · ` : ""}{labels[recent.kind]} · {isNoteComplete(recent) ? "已完成" : ["queued", "running"].includes(recent.state) ? "进行中" : "未完成"} · {new Date(recent.updatedAt).toLocaleDateString("zh-CN")}</small></span>
                  </button>
                  <span class="hint">打开 →</span>
                </div>
              {/each}
            </div>
          {/if}
        </div>

      {:else if view === "episode" && episode}
        <div class="page-wrap">
          <div class="course-head">
            <div class="course-head-main">
              <h1>{episode.courseTitle}</h1>
              <span class="hint">{episode.pages.length > 1 ? `${episode.title} · 第 ${episode.page}/${episode.pages.length} 节 · ` : ""}{clock(episode.duration)}</span>
            </div>
            <div class="course-head-side">
              <div class="toolbar">
                <a class="ghost btn-sm" href={episode.url} target="_blank" rel="noopener noreferrer">原视频 {@html icon("external", 13)}</a>
                <button id="change-video-trigger" class="ghost btn-sm" aria-expanded={changeVideoOpen} onclick={() => { link = episode!.url; changeVideoOpen = !changeVideoOpen; }}>{changeVideoOpen ? "收起链接" : "更换视频"}</button>
                <details class="menu" use:clampMenu>
                  <summary class="icon-btn" aria-label="分集媒体操作">{@html icon("more", 15)}</summary>
                  <div class="menu-panel">
                    <button disabled={busy} onclick={() => saveMedia("audio")}>{@html icon("download", 14)} 下载纯音轨 (.m4a)</button>
                    <button disabled={busy} onclick={() => saveMedia("video")}>{@html icon("download", 14)} 下载纯画面 (.mp4)</button>
                    <button disabled={busy} onclick={() => saveMedia("combined")}>{@html icon("download", 14)} 下载音画视频 (.mp4)</button>
                  </div>
                </details>
              </div>
              {#if episode.pages.length > 1}
                <div class="page-select" role="group" aria-label="切换课程选集">
                  <button disabled={busy || episode.page <= 1} onclick={() => selectPage(episode!.page - 1)} aria-label="上一节" title="上一节">‹</button>
                  <button aria-expanded={episodePickerOpen} aria-controls="episode-list" onclick={openDrawer}>选集 {episode.page}/{episode.pages.length}</button>
                  <button disabled={busy || episode.page >= episode.pages.length} onclick={() => selectPage(episode!.page + 1)} aria-label="下一节" title="下一节">›</button>
                </div>
              {/if}
            </div>
          </div>

          {#if changeVideoOpen}
            <form class="video-loader" onsubmit={(e) => { e.preventDefault(); void openLink(); }}>
              <label for="change-video-url" style="font-weight:500">B 站视频链接</label>
              <div class="toolbar">
                <input id="change-video-url" name="change-video-url" type="url" bind:value={link} placeholder="粘贴 B 站视频链接…" required disabled={busy} style="flex:1 1 240px" />
                <button class="primary btn-sm" disabled={busy}>{busy ? "载入中…" : "载入"}</button>
                <button class="secondary btn-sm" type="button" disabled={busy} onclick={() => { changeVideoOpen = false; document.querySelector<HTMLButtonElement>("#change-video-trigger")?.focus(); }}>取消</button>
              </div>
              {#if openTabs.length}
                <div class="toolbar"><span class="hint">已打开：</span>{#each openTabs as tab}<button type="button" class="open-tab-chip" onclick={() => { link = tab.url; void openLink(tab.id); }}>{tab.title}</button>{/each}</div>
              {/if}
            </form>
          {/if}

          {#if episode.pages.length > 1 && episodePickerOpen}
            {@const completedCourseCount = new Set(allNotes.filter((n) => isNoteComplete(n) && allEpisodes.find((e) => e.id === n.episodeId)?.bvid === episode?.bvid).map((n) => n.episodeId)).size}
            {@const pendingEpisodes = missingEpisodes(episode, allNotes, jobs)}
            <div class="drawer-backdrop" aria-hidden="true" onclick={closeDrawer}></div>
            <aside bind:this={episodeDrawer} id="episode-list" class="course-drawer" aria-label="课程选集">
              <div class="course-drawer-header">
                <div class="course-drawer-top"><span class="hint">课程选集</span><button class="icon-btn" aria-label="关闭课程选集" onclick={closeDrawer}>{@html icon("close", 15)}</button></div>
                <h2>{episode.courseTitle}</h2>
                <span class="hint">共 {episode.pages.length} 节 · 已完成 {completedCourseCount} 节 · 待整理 {Math.max(0, episode.pages.length - completedCourseCount)} 节</span>
                <button class="secondary btn-sm" disabled={busy || !pendingEpisodes.length || !hasModel || (selectedKind === "custom" && !customPrompt.trim())} onclick={queueMissingNotes}>批量生成{labels[selectedKind]}（{pendingEpisodes.length}）</button>
                <input id="episode-search" name="episode-search" aria-label="搜索选集" bind:value={episodeSearch} placeholder="搜索集数或小节标题…" />
              </div>
              <div class="course-drawer-list">
                {#each episode.pages.filter((p) => `${p.page} ${p.title}`.toLowerCase().includes(episodeSearch.trim().toLowerCase())) as page}
                  {@const epId = `${episode.bvid}:${page.cid}`}
                  {@const epNotes = allNotes.filter((n) => n.episodeId === epId)}
                  {@const statusLabel = epNotes.some(isNoteComplete) ? " · 已完成" : epNotes.some((n) => ["queued", "running"].includes(n.state)) ? " · 进行中" : epNotes.length ? " · 未完成" : ""}
                  <button class:active={page.page === episode.page} aria-current={page.page === episode.page ? "true" : undefined} disabled={busy} onclick={() => { closeDrawer(); if (page.page !== episode!.page) void selectPage(page.page); }}>
                    <span class="episode-number">{String(page.page).padStart(2, "0")}</span>
                    <span class="episode-copy"><strong>{page.title}</strong><small>{clock(page.duration)}{statusLabel}{page.page === episode.page ? " · 当前" : ""}</small></span>
                  </button>
                {:else}<p class="hint">没有匹配的分集。</p>{/each}
              </div>
            </aside>
          {/if}

          <div class="tabs" role="tablist" aria-label="学习功能区">
            <button role="tab" aria-selected={episodeTab === "notes"} class:active={episodeTab === "notes"} onclick={() => (episodeTab = "notes")}>笔记</button>
            <button role="tab" aria-selected={episodeTab === "transcript"} class:active={episodeTab === "transcript"} onclick={() => (episodeTab = "transcript")}>字幕与文字稿 {transcript ? `(${transcript.segments.length})` : "(无)"}</button>
            <button role="tab" aria-selected={episodeTab === "assistant"} class:active={episodeTab === "assistant"} onclick={() => { assistantTask = "ask"; episodeTab = "assistant"; }}>AI 助教</button>
            <button role="tab" aria-selected={episodeTab === "quiz"} class:active={episodeTab === "quiz"} onclick={() => (episodeTab = "quiz")}>随堂自测</button>
            <button role="tab" aria-selected={episodeTab === "cards"} class:active={episodeTab === "cards"} onclick={() => (episodeTab = "cards")}>记忆闪卡 {currentDueCount ? `(${currentDueCount})` : ""}</button>
          </div>

          {#if episodeTab === "notes"}
            <div class="kind-pills" role="group" aria-label="笔记形式">
              {#each Object.entries(labels) as [kind, label]}
                {@const kNote = notes.find((n) => n.kind === kind)}
                {@const dotCls = kNote ? (isNoteComplete(kNote) ? "done" : ["queued", "running"].includes(kNote.state) ? "active" : "error") : ""}
                <button class="kind-pill" class:active={selectedKind === kind} aria-pressed={selectedKind === kind} onclick={() => switchKind(kind as NoteKind)}>
                  {#if dotCls}<span class="dot {dotCls}" aria-hidden="true"></span>{/if}{label}
                </button>
              {/each}
            </div>
            <p class="hint" style="margin:0 0 10px">{descriptions[selectedKind]}</p>

            {#if selectedKind === "custom"}
              <div class="panel fields"><label for="custom-prompt">自定义要求<textarea id="custom-prompt" name="custom-prompt" rows="3" bind:value={customPrompt} oninput={changed} placeholder="说明你希望如何整理这节视频（例如：重点对比两种架构的寄存器差异）"></textarea></label></div>
            {/if}

            {#if noteJob && noteJob.state !== "done"}
              <div class="job" role="status">
                <span>{noteJob.stage}{noteJob.total ? ` · ${noteJob.completed}/${noteJob.total}` : ""}</span>
                {#if noteJob.error}<span class="error">{noteJob.error.replace(/^Error:\s*/i, "")}</span>{/if}
                <div class="actions">
                  {#if noteJob.state === "running" || noteJob.state === "queued"}<button class="ghost btn-sm" onclick={() => cancelJob(noteJob!)}>取消</button>
                  {:else}<button class="ghost btn-sm" onclick={() => retryJob(noteJob!)}>从断点继续重试</button>{/if}
                </div>
              </div>
            {/if}

            {#if noteJob?.output && noteJob.state !== "done"}
              <div class="panel fields">
                <h2>生成候选</h2><p class="hint" style="margin:0">笔记在生成期间被手动修改。请检查候选内容再决定是否覆盖。</p>
                <textarea class="markdown" readonly value={noteJob.output}></textarea>
                <div class="actions"><button class="primary btn-sm" onclick={() => applyCandidate(noteJob!)}>应用候选</button></div>
              </div>
            {/if}

            {#if !markdown.trim() && showPreview && (noteJob?.state === "running" || noteJob?.state === "queued")}
              <div class="panel transcript-empty" role="status"><strong>正在整理{labels[selectedKind]}…</strong><span class="hint">完成后将自动展示在此处，你可以先切换其他分集或视图。</span></div>
            {:else if !markdown.trim() && showPreview}
              <div class="panel">
                <p style="margin:0 0 10px">还没有{labels[selectedKind]}。生成后会写入带时间戳的结构化内容，可随时编辑。</p>
                <div class="checklist">
                  <div class="check-item"><span>模型连接：{hasModel ? "已配置" : "未配置"}</span>{#if !hasModel}<button class="ghost btn-sm" onclick={() => navigate("settings")}>去配置模型</button>{/if}</div>
                  <div class="check-item"><span>素材准备：{transcript ? `已就绪（${transcript.segments.length} 条）` : settings.model.mode === "omni" ? "全模态直读音视频" : "暂无文字稿"}</span>{#if !transcript && settings.model.mode !== "omni"}<button class="ghost btn-sm" onclick={() => (episodeTab = "transcript")}>去准备文字稿</button>{/if}</div>
                  {#if selectedKind === "custom"}<div class="check-item"><span>自定义要求：{customPrompt.trim() ? "已填写" : "请先在上方填写要求"}</span></div>{/if}
                </div>
                <div class="toolbar">
                  {#if noteJob && ["partial", "failed", "interrupted"].includes(noteJob.state)}
                    <button class="primary" disabled={busy} onclick={() => retryJob(noteJob!)}>从断点继续重试{noteJob.completed ? `（已保留 ${noteJob.completed}/${noteJob.total || noteJob.completed}）` : ""}</button>
                    <button class="secondary" disabled={busy || !hasModel || (!transcript && settings.model.mode !== "omni") || (selectedKind === "custom" && !customPrompt.trim())} onclick={() => queueNote()}>放弃进度重新生成</button>
                  {:else}
                    <button class="primary" disabled={busy || !hasModel || (!transcript && settings.model.mode !== "omni") || (selectedKind === "custom" && !customPrompt.trim())} onclick={() => queueNote()}>生成{labels[selectedKind]}</button>
                  {/if}
                  <button class="secondary" onclick={() => (showPreview = false)}>手动编辑</button>
                </div>
              </div>
            {:else}
              <div class="detail-actions">
                {#if currentNote}
                  <details class="menu" use:clampMenu>
                    <summary class="secondary btn-sm">{@html icon("tag", 14)} {currentNote.mark ? markLabels[currentNote.mark] : "标记"}</summary>
                    <div class="menu-panel">
                      <button onclick={() => setMark("star")}>{@html icon("star", 14)} 重点{currentNote!.mark === "star" ? " ✓" : ""}</button>
                      <button onclick={() => setMark("digest")}>{@html icon("question", 14)} 待消化{currentNote!.mark === "digest" ? " ✓" : ""}</button>
                      <button onclick={() => setMark("mastered")}>{@html icon("check", 14)} 已掌握{currentNote!.mark === "mastered" ? " ✓" : ""}</button>
                      <div class="menu-sep"></div>
                      <button class="danger" onclick={() => setMark(undefined)}>清除标记</button>
                    </div>
                  </details>
                  <button class="secondary btn-sm" aria-pressed={noteEditorOpen} onclick={() => (noteEditorOpen = !noteEditorOpen)}>{@html icon("edit", 14)} 批注</button>
                {/if}
                {#if showPreview && headings.length}
                  <details class="menu" use:clampMenu>
                    <summary class="secondary btn-sm">{@html icon("toc", 14)} 目录</summary>
                    <div class="menu-panel">{#each headings as heading, index}<button onclick={() => previewElement?.querySelectorAll("h1,h2,h3")[index]?.scrollIntoView({ behavior: "smooth" })}>{heading}</button>{/each}</div>
                  </details>
                {/if}
                <button class="secondary btn-sm" onclick={() => (showPreview = !showPreview)}>{showPreview ? "编辑" : "预览"}</button>
                {#if transcript && !sidePanelMode}<button class="secondary btn-sm" aria-pressed={splitTranscript} onclick={() => (splitTranscript = !splitTranscript)}>对照字幕</button>{/if}
                {#if markdown.trim()}
                  <button class="secondary btn-sm" onclick={() => navigator.clipboard.writeText(markdown).then(() => (message = "已复制到剪贴板。")).catch((e) => (message = String(e)))}>{@html icon("copy", 14)} 复制</button>
                  <details class="menu" use:clampMenu>
                    <summary class="secondary btn-sm">{@html icon("download", 14)} 导出</summary>
                    <div class="menu-panel">
                      <button onclick={() => download(`${title || "笔记"}.md`, markdown, "text/markdown;charset=utf-8")}>下载 Markdown (.md)</button>
                      <button onclick={exportCurrentZip}>Markdown 资源包 (.zip)</button>
                    </div>
                  </details>
                {/if}
                <details class="menu" use:clampMenu>
                  <summary class="icon-btn" aria-label="更多笔记操作">{@html icon("more", 15)}</summary>
                  <div class="menu-panel">
                    <button onclick={toggleRevisions}>{showRevisions ? "收起版本历史" : "版本历史"}</button>
                    <button onclick={() => flushNote("笔记已保存。")}>保存笔记</button>
                    <div class="menu-sep"></div>
                    <button disabled={busy} onclick={() => queueNote()}>{@html icon("refresh", 14)} 重新生成当前笔记</button>
                    <button disabled={busy} onclick={() => queueNote(true)}>补充画面分析</button>
                    <button disabled={busy} onclick={() => { assistantTask = "revise"; episodeTab = "assistant"; }}>用 AI 修订此笔记</button>
                  </div>
                </details>
              </div>

              {#if showPreview}<h2 class="note-display-title">{title || episode.title}</h2>
              {:else}<textarea id="note-title" name="note-title" class="note-heading" rows="1" aria-label="笔记标题" bind:value={title} oninput={changed} use:autoHeight></textarea>{/if}

              {#if noteEditorOpen && currentNote}
                <section class="panel fields"><label for="note-annotation">我的批注与待办<textarea id="note-annotation" name="note-annotation" rows="3" bind:value={noteAnnotation} oninput={changed}></textarea></label></section>
              {/if}

              {#if splitTranscript && transcript}
                <div class="panel" style="padding:10px 14px">
                  <div class="toolbar" style="justify-content:space-between;margin-bottom:6px"><strong>参考字幕（{transcript.segments.length} 条）</strong><button class="ghost btn-sm" onclick={() => (splitTranscript = false)}>收起</button></div>
                  <div class="cue-list" style="max-height:190px;border:1px solid var(--border);border-radius:6px">
                    {#each transcript.segments as seg}<div class="cue-row">{#if seg.start !== undefined}<button class="cue-time" onclick={() => jumpAt(seg.start!)}>{clock(seg.start)}</button>{/if}<span>{seg.text}</span></div>{/each}
                  </div>
                </div>
              {/if}

              {#if showRevisions}
                <section class="panel fields">
                  <div class="toolbar" style="justify-content:space-between"><h3>版本历史</h3><button class="ghost btn-sm" onclick={() => (showRevisions = false)}>收起</button></div>
                  {#each noteRevisions as rev}
                    <div class="library-row">
                      <span><strong>{rev.title}</strong><small>{new Date(rev.createdAt).toLocaleString("zh-CN")} · {rev.markdown.slice(0, 120)}{rev.markdown.length > 120 ? "…" : ""}</small></span>
                      <button class="secondary btn-sm" onclick={() => restoreRevision(rev)}>恢复</button>
                    </div>
                  {:else}<p class="hint" style="margin:0">还没有可恢复的旧版本。</p>{/each}
                </section>
              {/if}

              {#if showPreview}<article class="preview" bind:this={previewElement} use:enhancePreview>{@html rendered}</article>
              {:else}
                <div class="fields">
                  <label for="note-markdown">Markdown 笔记<textarea id="note-markdown" name="note-markdown" class="markdown" bind:value={markdown} oninput={changed} onpaste={pasteImage} placeholder="在这里编辑笔记；支持直接粘贴截图。生成内容将保留可恢复的修订版本。"></textarea></label>
                  <div class="actions">
                    <span class="spacer">{transcript ? `来源：${sourceLabels[transcript.source]}` : "尚无文字稿"} · {markdown.length.toLocaleString("zh-CN")} 字 · {noteDirty ? "未保存（自动保存中…）" : "已保存"} · Ctrl/Cmd+S</span>
                    <button class="secondary btn-sm" onclick={() => { if (noteDirty) void flushNote(); showPreview = true; }}>完成编辑</button>
                  </div>
                </div>
              {/if}
            {/if}

          {:else if episodeTab === "transcript"}
            <input class="transcript-file" type="file" accept=".txt,.srt,.vtt,text/plain" style="display:none" onchange={(e) => { void importText(e.currentTarget.files?.[0]); e.currentTarget.value = ""; }} />
            <section class="transcript-card">
              <div class="transcript-head">
                <div class="transcript-head-title">
                  <span class="dot" class:done={!!transcript} aria-hidden="true"></span><strong>字幕与文字稿</strong>
                  {#if transcript}
                    <span class="hint">{sourceLabels[transcript.source]} · {transcript.segments.length} 条 · {sourceText.length.toLocaleString("zh-CN")} 字</span>
                    {#if resolvedLanguage}<span class="transcript-lang">{resolvedLanguage}</span>{/if}
                  {:else}<span class="hint">暂无文字稿</span>{/if}
                </div>
                <div class="toolbar">
                  {#if subtitleLanguages.length}
                    <select id="subtitle-lang" name="subtitle-lang" aria-label="字幕语言" bind:value={subtitleLanguage} onchange={() => fetchSubtitle(subtitleLanguage)}>
                      {#each subtitleLanguages as item}<option value={item.id}>{item.name}{item.id.startsWith("ai-") ? " · AI" : ""}</option>{/each}
                    </select>
                  {/if}
                  <button class={transcript ? "secondary btn-sm" : "primary btn-sm"} disabled={busy || asrJob?.state === "running" || asrJob?.state === "queued"} onclick={startAsr}>{transcript ? "重新转写" : "提取音轨并转写"}</button>
                  <details class="menu" use:clampMenu>
                    <summary class="secondary btn-sm">更多 {@html icon("chevron", 13)}</summary>
                    <div class="menu-panel">
                      <button disabled={busy} onclick={() => fetchSubtitle()}>重新读取平台字幕</button>
                      <button onclick={() => document.querySelector<HTMLInputElement>(".transcript-file")?.click()}>导入替换 (.txt/.srt/.vtt)</button>
                      {#if transcript}
                        <div class="menu-sep"></div>
                        <button disabled={!sourceText} onclick={() => download(`${episode!.bvid}-p${episode!.page}.txt`, sourceText, "text/plain;charset=utf-8")}>导出纯文本 (.txt)</button>
                        <button disabled={draftDirty || reviewCount > 0} onclick={() => exportCues("srt")}>导出字幕 (.srt)</button>
                        <button disabled={draftDirty || reviewCount > 0} onclick={() => exportCues("vtt")}>导出字幕 (.vtt)</button>
                      {/if}
                    </div>
                  </details>
                </div>
              </div>

              {#if asrJob}
                <TranscriptionBar job={asrJob} dismissed={asrDismissed === `${asrJob.id}:${asrJob.updatedAt}`} onStop={cancelJob} onRetry={retryJob} onDismiss={() => (asrDismissed = `${asrJob.id}:${asrJob.updatedAt}`)} />
              {/if}

              {#if !transcript && !editorOpen}
                <div class="transcript-empty">
                  <strong>当前小节暂无字幕或文字稿</strong>
                  <span class="hint">无需播放视频，可在后台自动提取音轨并转写，或手动粘贴／导入已有文字稿。</span>
                  <div class="toolbar">
                    <button class="primary" disabled={busy || asrJob?.state === "running" || asrJob?.state === "queued"} onclick={startAsr}>提取音轨并转写</button>
                    <button class="secondary" disabled={busy} onclick={toggleEditor}>手动粘贴</button>
                    <button class="secondary" disabled={busy} onclick={() => document.querySelector<HTMLInputElement>(".transcript-file")?.click()}>导入文件</button>
                    <button class="ghost" disabled={busy} onclick={() => fetchSubtitle()}>重新检测字幕</button>
                  </div>
                </div>
              {:else if !transcript && editorOpen}
                <textarea id="paste-transcript" name="paste-transcript" class="srt-editor" rows="10" bind:value={cueText} placeholder="粘贴或输入课程文字稿（支持纯文本或 .srt/.vtt 格式）…" disabled={busy}></textarea>
                <div class="actions transcript-panel-actions">
                  <button class="secondary btn-sm" type="button" onclick={() => (editorOpen = false)}>取消</button>
                  <button class="primary btn-sm" disabled={busy || !cueText.trim()} onclick={saveCueDraft}>保存文字稿</button>
                </div>
              {:else if editorOpen}
                <textarea id="srt-transcript" name="srt-transcript" class="srt-editor" rows="18" bind:value={cueText} oninput={() => (draftDirty = true)} bind:this={cueTextArea} disabled={busy}></textarea>
                <div class="actions transcript-panel-actions">
                  <span class="spacer">{reviewCount ? `有 ${reviewCount} 条待校对时间轴，确认后可导出 SRT/VTT。` : "每段包含时间轴，修改后点击确认保存。"}</span>
                  <button class="secondary btn-sm" disabled={busy} onclick={replayCueText}>回听光标所在字幕</button>
                  <button class="secondary btn-sm" type="button" onclick={toggleEditor}>收起</button>
                  <button class="primary btn-sm" disabled={busy || (!draftDirty && !reviewCount)} onclick={saveCueDraft}>确认校对并保存</button>
                </div>
              {:else}
                <div class="cue-toolbar">
                  <input id="cue-search" name="cue-search" aria-label="搜索文字稿" bind:value={cueSearch} placeholder="搜索文字稿关键词…" />
                  {#if reviewCount}<button class="secondary btn-sm" aria-pressed={cueReviewOnly} onclick={() => (cueReviewOnly = !cueReviewOnly)}>仅看待校对 ({reviewCount})</button>{/if}
                  <button class="secondary btn-sm" onclick={toggleEditor}>展开 SRT 校对</button>
                </div>
                <div class="cue-list">
                  {#each visibleCues as { seg, idx } (idx)}
                    <div class="cue-row">
                      {#if seg.start !== undefined}<button class="cue-time" title="点击跳转到视频该时间点" onclick={() => jumpAt(seg.start!)}>{clock(seg.start)}</button>{/if}
                      <div class="cue-body">
                        {#if editingCueIndex === idx}
                          <input aria-label="编辑该句文字" bind:value={editingCueValue} onblur={() => commitCueEdit(idx)} onkeydown={(e) => { if (e.key === "Enter") commitCueEdit(idx); else if (e.key === "Escape") editingCueIndex = -1; }} />
                        {:else}
                          <button class="cue-text" title="点击编辑此句文字" onclick={() => { editingCueIndex = idx; editingCueValue = seg.text; }}>{seg.text}</button>
                        {/if}
                        {#if seg.review}<span class="cue-warn">{seg.review}<button class="ghost btn-sm" style="min-height:20px;padding:0 4px;font-size:11.5px" onclick={() => commitCueEdit(idx, true)}>确认无误</button></span>{/if}
                      </div>
                    </div>
                  {:else}<p class="hint" style="padding:16px">没有匹配的字幕条目。</p>{/each}
                </div>
                <div class="transcript-foot"><span>{draftDirty ? "正在保存修改…" : "点击左侧时间徽章跳播原视频；点击文字可单句校对。"}</span></div>
              {/if}
            </section>

          {:else if episodeTab === "assistant"}
            {#key episode.id}<Assistant bind:task={assistantTask} note={currentNote} {transcript} {episode} modelMode={settings.model.mode} {renderMarkdown} onNotify={(t) => (message = t)} onTimeLink={enhancePreview} onSyncTime={syncBilibiliTime} />{/key}
          {/if}
        </div>
      {/if}

      {#if view === "due-cards" || (view === "episode" && episode && (episodeTab === "quiz" || episodeTab === "cards"))}
        <div class="page-wrap">
          <Study
            episodeId={view === "due-cards" ? "" : episode!.id}
            kind={view === "due-cards" ? "cards" : (episodeTab as "quiz" | "cards")}
            cards={allCards} {jobs} episodes={allEpisodes} {hasModel} hasTranscript={!!transcript}
            onJump={jumpAt} downloadFile={download} onNotify={(t) => (message = t)} onRetry={retryJob}
            onBack={view === "due-cards" ? () => { view = "library"; allDueMode = false; } : undefined}
            onGoTranscript={() => (episodeTab = "transcript")} onGoSettings={() => navigate("settings")}
            onConfirmCardsMode={confirmCardsMode} bind:allDue={allDueMode}
          />
        </div>
      {:else if view === "library"}
        <div class="library-wrap">
          <div class="library-stats" aria-label="笔记库概况">
            <div><strong>{allNotes.length}</strong><span>笔记篇数</span></div>
            <div><strong>{new Set(allNotes.map((n) => allEpisodes.find((e) => e.id === n.episodeId)?.courseTitle).filter(Boolean)).size}</strong><span>学习课程</span></div>
            <div><strong>{Math.floor((completedSeconds + 30) / 3600)} 小时 {Math.round((completedSeconds % 3600) / 60) % 60} 分钟</strong><span>累计学习时长</span></div>
            <div><strong>{completedIds.size} / {savedEpisodeCount}</strong><span>已完成整理</span></div>
          </div>

          <div class="library-head">
            <div><span class="hint">本机资料</span><h2>已保存笔记 <small class="hint">共 {allNotes.length} 篇</small></h2></div>
            <div class="toolbar">
              <button class="secondary btn-sm" disabled={!dueCardCount} onclick={openDueCards}>复习到期闪卡 · {dueCardCount}</button>
              <details class="menu" use:clampMenu>
                <summary class="secondary btn-sm">备份与管理 {@html icon("chevron", 13)}</summary>
                <div class="menu-panel">
                  {#if settings.webdav.url}
                    <button disabled={busy} onclick={() => syncNow("both")}>双向同步（WebDAV）</button>
                    <button disabled={busy} onclick={() => syncNow("upload")}>上传到远程</button>
                    <button disabled={busy} onclick={() => syncNow("pull")}>从远程拉取合并</button>
                  {:else}<button onclick={() => { settingsGroup = "storage"; void navigate("settings"); }}>配置 WebDAV 同步 →</button>{/if}
                  <div class="menu-sep"></div>
                  <button disabled={busy} onclick={exportBackup}>导出完整备份 (.json)</button>
                  <label class="file">导入完整备份<input id="lib-import" name="lib-import" type="file" accept=".json,application/json" onchange={(e) => importBackup(e.currentTarget.files?.[0])} /></label>
                  <button disabled={busy} onclick={restoreLatestRevision}>恢复最近被覆盖的笔记</button>
                  <button disabled={!allCards.length} onclick={() => download("KeJi-Note-全部闪卡.tsv", cardsTsv(allCards), "text/tab-separated-values;charset=utf-8")}>导出全部闪卡 (.tsv)</button>
                  <div class="menu-sep"></div>
                  <button disabled={busy || !mediaAssets.length} onclick={clearMediaCache}>清理媒体缓存 · {formatBytes(mediaStats.total)}</button>
                  {#if syncConflicts.length}
                    <p class="menu-note">有 {syncConflicts.length} 份同步冲突：</p>
                    {#each syncConflicts as c}
                      <button onclick={() => download(`同步冲突-${c.updatedAt}.json`, c.baseline || "", "application/json;charset=utf-8")}>下载冲突快照</button>
                      <button disabled={busy || !c.baseline} onclick={() => restoreSnapshot(c.baseline!)}>恢复远端快照</button>
                    {/each}
                  {/if}
                  {#each recoveryPoints as p}<button disabled={busy || !p.baseline} onclick={() => restoreSnapshot(p.baseline!)}>恢复本机 · {new Date(p.updatedAt).toLocaleDateString("zh-CN")}</button>{/each}
                </div>
              </details>
            </div>
          </div>

          <div class="library-filters" class:filters-open={filtersOpen}>
            <input id="lib-search" name="lib-search" class="search" aria-label="搜索笔记" bind:value={search} placeholder="搜索课程、标题或正文…" />
            <button class="secondary filter-toggle" aria-expanded={filtersOpen} onclick={() => (filtersOpen = !filtersOpen)}>{@html icon("filter", 14)} 筛选</button>
            <div class="seg-tabs secondary-filter" aria-label="笔记状态筛选">
              <button class:active={progressFilter === "all"} onclick={() => (progressFilter = "all")}>全部</button>
              <button class:active={progressFilter === "done"} onclick={() => (progressFilter = "done")}>已完成</button>
              <button class:active={progressFilter === "active"} onclick={() => (progressFilter = "active")}>进行中</button>
              <button class:active={progressFilter === "incomplete"} onclick={() => (progressFilter = "incomplete")}>未完成</button>
            </div>
            <select id="lib-mark" name="lib-mark" class="secondary-filter" aria-label="按学习标记筛选" bind:value={markFilter}>
              <option value="">全部标记</option><option value="star">重点</option><option value="digest">待消化</option><option value="mastered">已掌握</option>
            </select>
            <select id="lib-model" name="lib-model" class="secondary-filter" aria-label="按模型筛选" bind:value={modelFilter}>
              <option value="">全部模型</option>{#each [...new Set(allNotes.map((n) => n.model).filter(Boolean))] as m}<option value={m}>{m}</option>{/each}
            </select>
            <div class="seg-tabs secondary-filter" aria-label="分组方式">
              <button class:active={libraryGroup === "course"} onclick={() => (libraryGroup = "course")}>按课程</button>
              <button class:active={libraryGroup === "time"} onclick={() => (libraryGroup = "time")}>按时间</button>
            </div>
          </div>

          <p class="hint" style="margin:8px 0 12px">{settings.webdav.auto ? "WebDAV 自动同步已开启。" : "自动同步未开启；可在上方「备份与管理」手动同步。"}</p>

          {#each filteredCourses as course}
            {@const groupNotes = filteredNotes.filter((n) => groupName(n) === course)}
            {@const doneCourseEps = new Set(groupNotes.filter(isNoteComplete).map((n) => n.episodeId)).size}
            <details class="course-group" open>
              <summary>
                <span class="chev">{@html icon("chevron", 14)}</span>
                <div>
                  <div>{course}</div>
                  <small>{libraryGroup === "course" ? `已完成 ${doneCourseEps} / ${allEpisodes.find((e) => e.courseTitle === course)?.pages.length ?? "?"} 讲 · ` : ""}最近更新 {new Date(Math.max(...groupNotes.map((n) => n.updatedAt))).toLocaleString("zh-CN")}</small>
                </div>
              </summary>
              <div class="list">
                {#each groupNotes as note}
                  {@const noteEp = allEpisodes.find((e) => e.id === note.episodeId)}
                  {@const hasPrefix = noteEp && (note.title.startsWith(`P${noteEp.page}`) || note.title.startsWith(`${noteEp.page}.`))}
                  <div class="library-row">
                    <button onclick={() => openLibraryNote(note)}>
                      <span>
                        <strong>{#if noteEp && !hasPrefix}P{noteEp.page} · {/if}{note.title}</strong>
                        <small>{note.mark ? `${markLabels[note.mark]} · ` : ""}{note.note?.trim() ? "批注 · " : ""}{note.markdown.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "") || "暂无正文"}</small>
                        <small>{isNoteComplete(note) ? "已完成" : ["queued", "running"].includes(note.state) ? "进行中" : "未完成"} · {noteEp ? clock(noteEp.duration) : ""} · {labels[note.kind]} · {new Date(note.updatedAt).toLocaleString("zh-CN")}</small>
                      </span>
                    </button>
                    <details class="menu" use:clampMenu>
                      <summary class="icon-btn" aria-label={`更多操作：${note.title}`}>{@html icon("more", 15)}</summary>
                      <div class="menu-panel">
                        {#if noteEp}<a href={noteEp.url} target="_blank" rel="noopener noreferrer">原视频 {@html icon("external", 13)}</a>{/if}
                        <button disabled={busy} onclick={() => run(async () => download(`${note.title}.zip`, await noteZip(note), "application/zip"))}>导出资源包 (.zip)</button>
                        <button onclick={() => renameLibraryNote(note)}>重命名</button>
                        <div class="menu-sep"></div>
                        <button class="danger" onclick={() => deleteLibraryNote(note)}>删除笔记</button>
                      </div>
                    </details>
                  </div>
                {/each}
              </div>
            </details>
          {:else}<p class="hint">还没有匹配的笔记。</p>{/each}
        </div>

      {:else if view === "settings"}
        <div class="settings-layout">
          <nav class="settings-nav" aria-label="设置分组">
            <button class="nav-btn" class:active={settingsGroup === "model"} onclick={() => { message = ""; settingsGroup = "model"; }}>01 模型与生成</button>
            <button class="nav-btn" class:active={settingsGroup === "asr"} onclick={() => { message = ""; settingsGroup = "asr"; }}>02 语音转写</button>
            <button class="nav-btn" class:active={settingsGroup === "storage"} onclick={() => { message = ""; settingsGroup = "storage"; }}>03 存储与备份</button>
            <p class="hint" style="padding:0 12px">切换分组不会丢失未保存的修改。</p>
          </nav>

          <div class="settings-section">
            {#if settingsGroup === "model"}
              <div><h2>模型与生成</h2><p class="hint">配置 OpenAI 兼容模型接口、模型能力和分段生成参数。</p></div>
              <div class="panel fields">
                <label for="model-url">API 地址<input id="model-url" name="model-url" type="url" placeholder="https://…/v1/chat/completions" bind:value={settings.model.url} /><small class="hint">可填写 /v1 基础地址，请求时自动补全 /chat/completions。</small></label>
                <label for="model-name">模型名称<input id="model-name" name="model-name" bind:value={settings.model.model} /><small class="hint">实际发送给 API 的模型 ID。</small></label>
                <label for="model-mode">模型能力<select id="model-mode" name="model-mode" bind:value={settings.model.mode}>
                  <option value="text">仅文本（只读文字稿）</option><option value="image">图文多模态（文字稿 + 关键帧截图）</option>
                  <option value="video">视频画面（文字稿 + 视频画面，不含音轨）</option><option value="omni">音视频全模态（免字幕直接理解画面与声音）</option>
                </select></label>
                <label for="model-key">API Key<input id="model-key" name="model-key" type="password" bind:value={settings.model.key} /><small class="hint">仅保存在本机浏览器中，只在请求时发送给你配置的 API 服务。</small></label>
                <label for="model-parallel">笔记分段并行数<select id="model-parallel" name="model-parallel" bind:value={settings.model.parallel}>
                  <option value={1}>1 段（顺序处理）</option><option value={2}>2 段（推荐）</option><option value={3}>3 段</option><option value={4}>4 段</option>
                </select><small class="hint">长文字稿按可用上下文动态分段并行处理（最多 4 段），然后整合汇总。</small></label>
                <details class="panel" style="margin:0">
                  <summary style="cursor:pointer;font-weight:500">高级生成偏好</summary>
                  <div class="fields" style="margin-top:12px">
                    <label for="model-prompt">全局附加提示词（适用于所有笔记形式）<textarea id="model-prompt" name="model-prompt" rows="3" bind:value={settings.model.prompt} placeholder="留空则不追加；填写后将作为额外要求附在所有类型的笔记生成中"></textarea></label>
                    <label for="model-ctx">模型上下文 token 数<input id="model-ctx" name="model-ctx" type="number" min="4096" step="1024" bind:value={settings.model.contextTokens} /></label>
                    <label for="model-temp">生成随机度（Temperature）<input id="model-temp" name="model-temp" type="number" min="0" max="2" step="0.1" bind:value={settings.model.temperature} /><small class="hint">控制输出发散程度（0–2），推荐 0.2–0.4。</small></label>
                  </div>
                </details>
                <div class="actions"><button class="secondary btn-sm" disabled={busy} onclick={testModel}>测试模型连接</button></div>
              </div>

            {:else if settingsGroup === "asr"}
              <div><h2>语音转写</h2><p class="hint">没有字幕时可提取音轨通过 VAD 分段转写，支持 Whisper、音频 Chat 与 Ollama 原生 ASR。</p></div>
              <div class="panel fields">
                <label for="asr-url">转写服务地址<input id="asr-url" name="asr-url" type="url" placeholder="https://…/v1/audio/transcriptions" bind:value={settings.asr.url} /><small class="hint">支持 /v1/audio/transcriptions、音频 /v1/chat/completions 和 Ollama /api/chat。</small></label>
                <label for="asr-model">识别模型<input id="asr-model" name="asr-model" bind:value={settings.asr.model} /><small class="hint">例如 whisper-1 或 qwen3-asr。</small></label>
                <label for="asr-glossary">专业词汇（{settings.asr.glossary.length}/200）<textarea id="asr-glossary" name="asr-glossary" rows="3" maxlength="200" bind:value={settings.asr.glossary}></textarea><small class="hint">用英文逗号分隔课程专有名词或缩写，帮助模型更准确识别。</small></label>
                <label for="asr-key">API Key<input id="asr-key" name="asr-key" type="password" bind:value={settings.asr.key} /><small class="hint">可选；仅发送给你配置的转写服务。</small></label>
                <div class="actions"><button class="secondary btn-sm" disabled={busy} onclick={testAsr}>测试 ASR 音频请求</button></div>
              </div>

            {:else}
              <div><h2>存储与备份</h2><p class="hint">管理界面主题、本机完整备份、WebDAV 同步与媒体缓存。</p></div>
              <div class="panel fields">
                <label for="theme-select">界面主题<select id="theme-select" name="theme-select" value={theme} onchange={(e) => applyTheme(e.currentTarget.value as Theme)}>
                  <option value="auto">跟随系统</option><option value="light">浅色模式</option><option value="dark">深色模式</option>
                </select></label>
              </div>
              <div class="panel fields">
                <h3>本机完整备份</h3>
                <p class="hint" style="margin:0">导出包含笔记、闪卡、自测与批注的 JSON；导入时按更新时间自动合并较新记录，并在导入前保存恢复点。</p>
                <div class="toolbar"><button class="secondary btn-sm" disabled={busy} onclick={exportBackup}>导出备份 (.json)</button><label class="file btn-sm">导入备份<input id="settings-import" name="settings-import" type="file" accept=".json,application/json" onchange={(e) => void importBackup(e.currentTarget.files?.[0])} /></label></div>
              </div>
              <div class="panel fields">
                <h3>WebDAV 同步</h3>
                <label for="webdav-url">WebDAV 备份地址（可选）<input id="webdav-url" name="webdav-url" type="url" bind:value={settings.webdav.url} /></label>
                <label for="webdav-user">WebDAV 用户名（可选）<input id="webdav-user" name="webdav-user" bind:value={settings.webdav.username} /></label>
                <label for="webdav-pass">WebDAV 密码或应用专用密码（可选）<input id="webdav-pass" name="webdav-pass" type="password" bind:value={settings.webdav.password} /></label>
                <label class="check" for="webdav-auto"><input id="webdav-auto" name="webdav-auto" type="checkbox" bind:checked={settings.webdav.auto} />变更后自动同步</label>
                <div class="actions"><button class="secondary btn-sm" disabled={busy} onclick={testWebdav}>测试 WebDAV 连接</button></div>
              </div>
              <div class="panel fields">
                <h3>媒体缓存</h3>
                <strong>总计 {formatBytes(mediaStats.total)}</strong>
                <div class="toolbar hint"><span>采样画面 {formatBytes(mediaStats.video)}</span><span>视频片段 {formatBytes(mediaStats.clip)}</span><span>音画合成 {formatBytes(mediaStats.combined)}</span><span>音轨 {formatBytes(mediaStats.audio)}</span></div>
                <p class="hint" style="margin:0">已缓存 {mediaEpisodeCount} 个分集；不会影响文字稿、笔记与图片。</p>
                <div class="actions"><button class="secondary btn-sm" disabled={busy || !mediaAssets.length} onclick={clearMediaCache}>清理全部媒体缓存</button></div>
              </div>
              <p class="hint"><strong>快捷键</strong>：打开工作区 Alt+Shift+K · 保存笔记 Ctrl/Cmd+S · 发送助教 Ctrl/Cmd+Enter · <button class="ghost btn-sm" type="button" onclick={() => void browser.tabs.create({ url: "chrome://extensions/shortcuts" })}>更改快捷键 {@html icon("external", 13)}</button></p>
              <details class="panel" style="margin:0">
                <summary style="cursor:pointer;font-weight:500">已授权域名与隐私</summary>
                <p class="hint" style="margin:8px 0 0">笔记和设置保存在本机；只有已授权的模型、ASR 与 WebDAV 服务会收到对应请求。</p>
                <div class="origin-list">{#each authorizedOrigins as origin}<code class="origin-chip">{origin}</code>{:else}<small class="hint">暂未授权第三方服务域名；保存或测试配置时将请求对应权限。</small>{/each}</div>
              </details>
            {/if}

            <div class="settings-sticky">
              {#if settingsDirty}<span class="hint" style="margin-right:auto">有未保存的设置修改</span>{/if}
              <button class="primary" disabled={busy} onclick={persistSettings}>保存全部设置</button>
            </div>
          </div>
        </div>
      {/if}
    </main>
  </div>
</div>
