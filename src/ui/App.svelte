<script lang="ts">
  import { onMount, tick } from "svelte";
  import { liveQuery } from "dexie";
  import { browser } from "wxt/browser";
  import { marked } from "marked";
  import DOMPurify from "dompurify";
  import { icon } from "./icons";
  import { addImage, noteZip } from "../lib/assets";
  import { createCard, isEpisodeMastered, isNoteComplete } from "../lib/learn";
  import { keyframeBlob, mediaFile } from "../lib/media";
  import type { StreamTargetChunk } from "mediabunny";
  import { episodeOfPage, missingEpisodes } from "../lib/batch";
  import "katex/dist/katex.min.css";
  import { chat, parseAnnotations, preprocessMarkdown, serializeAnnotations, type AnnoItem } from "../lib/model";
  import { transcribe } from "../lib/asr";
  import { capture, importSnapshot, validateSnapshot } from "../lib/backup";
  import { authorization, syncWebdav } from "../lib/sync";
  import Study from "./Study.svelte";
  import Assistant from "./Assistant.svelte";
  import Library from "./Library.svelte";
  import TranscriptionBar from "./TranscriptionBar.svelte";
  import { createJob, db, pruneWorkspaces, saveNote, type Asset, type Revision } from "../lib/db";
  import { BILIBILI_MATCHES, cleanTabTitle, getEpisode, getPlatformTranscript, isBilibiliVideoUrl } from "../lib/bilibili";
  import { defaultSettings, getSettings, saveSettings } from "../lib/settings";
  import { clock, exportSubtitle, formatInlineTranscript, langName, parseClock, parseSubtitle, parseInlineTranscript, validateCues } from "../lib/subtitles";
  import type { Episode, Job, Note, NoteKind, Quiz, Review, Segment, Settings, StudyCard, Transcript, Workspace } from "../lib/types";

  type View = "episode" | "library" | "settings" | "due-cards";
  type EpisodeTab = "notes" | "transcript" | "assistant" | "quiz" | "cards";
  type Theme = "auto" | "light" | "dark";
  type ModalSpec = {
    title: string; body?: string; inputLabel?: string; inputValue?: string;
    inputLabel2?: string; inputValue2?: string; inputLabel3?: string; inputValue3?: string;
    actions: { value: string; label: string; kind?: "primary" | "secondary" | "danger-btn" }[];
  };

  const labels: Record<NoteKind, string> = { detailed: "详细笔记", summary: "精简总结", steps: "实操步骤", timeline: "时间线梳理", custom: "自定义笔记" };
  const descriptions: Record<NoteKind, string> = {
    detailed: "目标+主线+核心机制（4–7小节精炼版）", summary: "3分钟一页速览：主旨、因果与对照表",
    steps: "前置条件、命令模板、验证与排错", timeline: "6–10阶段起止脉络与转折节点", custom: "按你的要求自由组织笔记结构",
  };
  const sourceLabels: Record<Transcript["source"], string> = { platform: "平台字幕", asr: "语音转写", paste: "手动粘贴", file: "文件导入", edited: "已校对" };
  const markLabels: Record<NonNullable<Note["mark"]>, string> = { star: "重点", digest: "待消化", mastered: "已掌握" };
  const modelPresets = [
    ["DeepSeek", "https://api.deepseek.com/v1", "deepseek-chat"],
    ["OpenAI", "https://api.openai.com/v1", "gpt-4o-mini"],
    ["硅基流动", "https://api.siliconflow.cn/v1", "Qwen/Qwen2.5-72B-Instruct"],
    ["通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"],
    ["Ollama 本地", "http://127.0.0.1:11434/v1", "qwen3:8b"],
  ] as const;
  const asrPresets = [
    ["Ollama (Qwen3-ASR)", "http://127.0.0.1:11434/api/chat", "qwen3-asr"],
    ["OpenAI Whisper", "https://api.openai.com/v1/audio/transcriptions", "whisper-1"],
    ["硅基流动 ASR", "https://api.siliconflow.cn/v1/audio/transcriptions", "FunAudioLLM/SenseVoiceSmall"],
  ] as const;
  const query = new URLSearchParams(location.search);
  const sidePanelMode = location.pathname.endsWith("/sidepanel.html") || query.get("mode") === "sidepanel";

  let view: View = (["episode", "library", "settings", "due-cards"].includes(query.get("view") || "") ? query.get("view") : "episode") as View;
  let episodeTab: EpisodeTab = (["notes", "transcript", "assistant", "quiz", "cards"].includes(query.get("tab") || "") ? query.get("tab") : "notes") as EpisodeTab;
  let fromLibrary = query.get("from") === "library";
  let settingsGroup: "model" | "asr" | "storage" | "study" = (["model", "asr", "storage", "study"].includes(query.get("group") || "") ? query.get("group") : "model") as "model" | "asr" | "storage" | "study";
  let theme: Theme = "auto";
  let sysDark = false;
  let scrollY = 0;
  let workspace: Workspace | undefined;
  let episode: Episode | undefined;
  let transcript: Transcript | undefined;
  let subtitleLanguages: { id: string; name: string }[] = [];
  let subtitleLanguage = "";
  let noteRevisions: Revision[] = [];
  let showRevisions = false;
  let allNotes: Note[] = [];
  let allQuizzes: Quiz[] = [];
  let allCards: StudyCard[] = [];
  let allReviews: Review[] = [];
  let allEpisodes: Episode[] = [];
  let jobs: Job[] = [];
  let transcriptEpIds = new Set<string>();
  let mediaAssets: Asset[] = [];
  let assetUrls: Record<string, string> = {};
  let syncConflicts: { id: string; baseline?: string; updatedAt: number }[] = [];
  let recoveryPoints: typeof syncConflicts = [];
  let selectedKind: NoteKind = (query.get("kind") && query.get("kind")! in labels ? query.get("kind") : "detailed") as NoteKind;
  let title = "";
  let markdown = "";
  let customPrompt = "";
  let cueText = "";
  let link = "";
  let noteAnnotation = "";
  let annoDraft = "";
  let annoDraftTime: number | undefined = undefined;
  let annoRaw = false;
  let draftSegments: Segment[] = [];
  let cueTextArea: HTMLTextAreaElement;
  let noteArea: HTMLTextAreaElement;
  let cueSearch = "";
  let railCueSearch = "";
  let episodeSearch = "";
  let cueReviewOnly = false;
  let draftDirty = false;
  let changeVideoOpen = false;
  let episodePickerOpen = false;
  let editingCueIndex = -1;
  let editingRevision = 0;
  let editingCueValue = "";
  let draftBaseId = "";
  let editingNoteId = "";
  let draftBaseUpdatedAt = 0;
  let activeCueIdx = -1;
  let activeHeadingIdx = 0;
  let railOpen = true;
  let railTab: "toc" | "notes" | "cues" = "toc";
  let openTabs: { id?: number; title: string; url: string }[] = [];
  let episodeDrawer: HTMLElement;
  let settings: Settings = structuredClone(defaultSettings);
  let savedSettings: Settings = structuredClone(defaultSettings);
  let allDueMode = view === "due-cards";
  let busy = false;
  let settingsLoaded = false;
  let noteDirty = false;
  let showPreview = true;
  let noteEditorOpen = false;
  let editorOpen = false;
  let reveal: Record<string, boolean> = {};
  let followVideo = false;
  let liveTime: number | undefined = undefined;
  let assistantTask: "ask" | "feynman" | "revise" = "ask";
  let assistantDraft: { task: "ask" | "feynman" | "revise"; text: string; auto?: boolean } | null = null;
  let selQuote = "";
  let selStart: number | undefined = undefined;
  let selPos = { x: 0, y: 0 };
  let authorizedOrigins: string[] = [];
  let asrDismissed = "";
  let message = query.get("error") || "";
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let transcriptSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let previewElement: HTMLElement;
  let modalEl: HTMLDialogElement;
  let modalSpec: ModalSpec | null = null;
  let modalInput = "";
  let modalInput2 = "";
  let modalInput3 = "";
  let modalResolve: ((val: string | null) => void) | undefined;
  let wsSubscription: { unsubscribe(): void } | undefined;

  const isBusy = (s?: string) => s === "queued" || s === "running";
  const isErrorText = (v: string) => /失败|错误|无效|没有|未|超|不能|冲突|中断|中止|请先|找不到|无法|请到/.test(v);
  const noteStatusText = (n: Note) => (isNoteComplete(n) ? "已完成" : isBusy(n.state) ? "进行中" : "未完成");
  const formatBytes = (b: number) =>
    b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`;
  const stripLeadingH1 = (md: string) => {
    const s = md.replace(/^\s*#\s+[^\n]+\n+/, "");
    return s.trim() ? s : md;
  };
  const stripKey = <T extends { key: string }>({ key: _k, ...rest }: T) => rest;
  const copyMarkdown = () =>
    navigator.clipboard.writeText(markdown).then(() => (message = "已复制到剪贴板。")).catch((e) => (message = String(e)));
  const notifyBadge = () => void browser.runtime.sendMessage({ type: "badge" }).catch(() => {});

  function scrollHeading(index: number) {
    if (showPreview) {
      previewElement?.querySelectorAll("h1,h2,h3")[index]?.scrollIntoView({ behavior: "smooth" });
      return;
    }
    const target = headings[index];
    if (!noteArea || !target) return;
    let charOffset = 0;
    let seen = 0;
    for (const line of markdown.split("\n")) {
      const m = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
      if (m) {
        if (seen === index || m[2]!.trim() === target.text) {
          noteArea.focus();
          noteArea.setSelectionRange(charOffset, charOffset + line.length);
          noteArea.scrollTop = Math.max(0, (charOffset / Math.max(1, markdown.length)) * noteArea.scrollHeight - 40);
          return;
        }
        seen += 1;
      }
      charOffset += line.length + 1;
    }
  }

  $: resolvedDark = theme === "dark" || (theme === "auto" && sysDark);
  $: {
    clearTimeout(noticeTimer);
    if (message && !isErrorText(message)) noticeTimer = setTimeout(() => (message = ""), 4500);
  }
  function renderMarkdown(text: string, urls: Record<string, string> = assetUrls) {
    return DOMPurify.sanitize(String(marked.parse(preprocessMarkdown(text, urls))), {
      ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
    });
  }
  $: rendered = renderMarkdown(showPreview ? stripLeadingH1(markdown) : markdown, assetUrls);
  $: annoItems = parseAnnotations(noteAnnotation);
  $: openAnnoCount = annoItems.filter((i) => !i.done).length;
  $: headings = rendered
    ? [...new DOMParser().parseFromString(rendered, "text/html").body.querySelectorAll("h1,h2,h3")].map((el) => ({
        text: el.textContent?.trim() || "",
        level: Number(el.tagName[1] || 2),
      }))
    : [];
  $: sectionLevel = headings.some((h) => h.level === 2)
    ? 2
    : headings.length
      ? Math.min(...headings.map((h) => h.level))
      : 2;
  $: if (previewElement && currentNote) {
    for (const h of previewElement.querySelectorAll("h1, h2, h3")) {
      const isPrimary = Number(h.tagName[1]) === sectionLevel;
      const st = isPrimary ? currentNote.sectionMarks?.[h.textContent?.trim() || ""] : undefined;
      if (st) h.setAttribute("data-sec", st);
      else h.removeAttribute("data-sec");
    }
  }
  $: notes = allNotes.filter((n) => n.episodeId === episode?.id);
  $: currentNote = notes.find((n) => n.kind === selectedKind);
  $: siblingNotes = episode
    ? allEpisodes
        .filter((e) => e.bvid === episode!.bvid && e.id !== episode!.id)
        .flatMap((ep) => {
          const n =
            allNotes.find((x) => x.episodeId === ep.id && isNoteComplete(x) && x.kind === "summary")
            || allNotes.find((x) => x.episodeId === ep.id && isNoteComplete(x));
          return n ? [{ episodeId: ep.id, label: `P${ep.page} · ${ep.title}`, markdown: n.markdown }] : [];
        })
        .sort((a, b) => a.label.localeCompare(b.label, "zh-CN", { numeric: true }))
    : [];
  $: asrJob = jobs.filter((j) => j.kind === "asr" && j.episodeId === episode?.id).at(-1);
  $: noteJob = jobs.filter((j) => j.kind === "note" && j.episodeId === episode?.id && (j.noteId === currentNote?.id || (!currentNote && !j.noteId))).at(-1);
  $: activeJobs = jobs.filter((j) => isBusy(j.state));
  $: failedJobs = [...new Map(jobs.map((j) => [`${j.kind}:${j.episodeId}:${j.noteId || ""}`, j])).values()]
    .filter((j) => ["failed", "partial", "interrupted"].includes(j.state))
    .slice(-5)
    .reverse();
  $: hasModel = !!(settings.model.url && settings.model.model);
  $: canQueueNote = hasModel && (!!transcript || settings.model.mode === "omni") && (selectedKind !== "custom" || !!customPrompt.trim());
  $: sourceText = draftSegments.map((s) => s.text).join("\n");
  $: bulkEstimated =
    !!transcript?.estimated
    || (draftSegments.length > 0 && draftSegments.filter((s) => s.review?.includes("估算")).length >= Math.ceil(draftSegments.length * 0.5));
  $: reviewCount = draftSegments.filter((s) => !!s.review && (!bulkEstimated || !s.review.includes("估算"))).length;
  $: visibleCues = draftSegments
    .map((seg, idx) => ({ seg, idx }))
    .filter(
      ({ seg }) =>
        (!cueReviewOnly || (!!seg.review && (!bulkEstimated || !seg.review.includes("估算"))))
        && (!cueSearch.trim() || seg.text.toLowerCase().includes(cueSearch.trim().toLowerCase())),
    );
  $: railCues = draftSegments
    .map((seg, idx) => ({ seg, idx }))
    .filter(({ seg }) => !railCueSearch.trim() || seg.text.toLowerCase().includes(railCueSearch.trim().toLowerCase()));
  $: resolvedLanguage = langName(subtitleLanguages.find((l) => l.id === subtitleLanguage)?.name || transcript?.language || "");
  $: activeCards = allCards.filter((c) => !c.suspended);
  $: dueCardCount = activeCards.filter((c) => c.dueAt <= Date.now()).length;
  $: currentDueCount = activeCards.filter((c) => c.episodeId === episode?.id && c.dueAt <= Date.now()).length;
  $: todayReviews = allReviews.filter((r) => r.at >= new Date().setHours(0, 0, 0, 0)).length;
  $: nextAnyDueAt = activeCards.length ? Math.min(...activeCards.map((c) => c.dueAt)) : 0;
  $: recentEpisodes = (() => {
    const map = new Map<string, { ep?: Episode; notes: Note[]; primary: Note; latest: number }>();
    for (const n of allNotes) {
      const prev = map.get(n.episodeId);
      if (!prev) {
        map.set(n.episodeId, { ep: allEpisodes.find((e) => e.id === n.episodeId), notes: [n], primary: n, latest: n.updatedAt });
      } else {
        prev.notes.push(n);
        if (n.updatedAt >= prev.latest) {
          prev.primary = n;
          prev.latest = n.updatedAt;
        }
      }
    }
    return [...map.values()].sort((a, b) => b.latest - a.latest).slice(0, 5);
  })();
  $: mediaStats = mediaAssets.reduce(
    (s, item) => {
      s.total += item.blob.size;
      if (item.mediaType) s[item.mediaType] += item.blob.size;
      return s;
    },
    { total: 0, audio: 0, video: 0, clip: 0, combined: 0 },
  );
  $: mediaEpisodeCount = new Set(mediaAssets.map((item) => item.episodeId).filter(Boolean)).size;
  $: settingsDirty = JSON.stringify(settings) !== JSON.stringify(savedSettings);
  $: showStudy = view === "due-cards" || (view === "episode" && !!episode && (episodeTab === "quiz" || episodeTab === "cards"));
  $: railHasTab = { toc: headings.length > 0, notes: !!currentNote, cues: !!transcript };
  $: effectiveRailTab = railHasTab[railTab] ? railTab : railHasTab.toc ? "toc" : railHasTab.notes ? "notes" : "cues";
  $: showRail = !sidePanelMode && railOpen && railHasTab[effectiveRailTab];

  const refreshOrigins = () => void browser.permissions.getAll().then(({ origins }) => (authorizedOrigins = origins || []));
  const refreshOpenTabs = () => void browser.tabs.query({ url: BILIBILI_MATCHES }).then((tabs) =>
    (openTabs = tabs.flatMap((t) => (t.id && t.title && isBilibiliVideoUrl(t.url) ? [{ id: t.id, title: cleanTabTitle(t.title), url: t.url! }] : []))),
  );

  function applyTheme(next: Theme) {
    theme = next;
    try { localStorage.setItem("keji-note:theme", next); } catch {}
    document.documentElement.dataset.theme = next === "dark" || (next === "auto" && sysDark) ? "dark" : "light";
  }

  function syncNoteFields(note: Note | undefined) {
    title = note?.title || episode?.title || "";
    markdown = note?.markdown || ""; noteAnnotation = note?.note || ""; customPrompt = note?.customPrompt || "";
    editingRevision = note?.revision || 0; editingNoteId = note?.id || "";
  }

  function watchWorkspace(wsId: string) {
    wsSubscription?.unsubscribe();
    if (!wsId) return;
    wsSubscription = liveQuery(() => db.workspaces.get(wsId)).subscribe((value) => { workspace = value; void loadEpisode(); });
  }

  onMount(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    sysDark = mq.matches;
    const onMq = () => { sysDark = mq.matches; if (theme === "auto") applyTheme("auto"); };
    try {
      const saved = (localStorage.getItem("keji-note:theme") || localStorage.getItem("bbbnote:theme")) as Theme | null;
      applyTheme(saved && ["auto", "light", "dark"].includes(saved) ? saved : "auto");
      asrDismissed = localStorage.getItem("keji-note:asr-dismissed") || "";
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
      liveQuery(() => db.cards.toArray()).subscribe((v) => { allCards = v.filter((c) => !c.deleted); }),
      liveQuery(() => db.reviews.toArray()).subscribe((v) => (allReviews = v)),
      liveQuery(() => db.quizzes.toArray()).subscribe((v) => (allQuizzes = v)),
      liveQuery(() => db.episodes.toArray()).subscribe((v) => (allEpisodes = v)),
      liveQuery(() => db.assets.toArray()).subscribe((v) => {
        Object.values(assetUrls).forEach(URL.revokeObjectURL);
        mediaAssets = v.filter((i) => !!i.mediaType);
        assetUrls = Object.fromEntries(v.filter((i) => !i.mediaType).map((i) => [i.id, URL.createObjectURL(i.blob)]));
      }),
      liveQuery(() => db.transcripts.toArray()).subscribe((v) => { transcriptEpIds = new Set(v.filter((t) => t.segments.length).map((t) => t.episodeId)); void loadTranscript(); }),
      liveQuery(() => db.jobs.toArray()).subscribe((v) => (jobs = v.sort((a, b) => a.createdAt - b.createdAt))),
      liveQuery(() => db.sync.toArray()).subscribe((v) => {
        const sort = (p: string) => v.filter((i) => i.id.startsWith(p)).sort((a, b) => b.updatedAt - a.updatedAt);
        syncConflicts = sort("conflict:"); recoveryPoints = sort("restore:");
      }),
    ];
    void getSettings().then((v) => { settings = v; savedSettings = structuredClone(v); settingsLoaded = true; });
    refreshOrigins(); refreshOpenTabs();
    const onTab = () => refreshOpenTabs();
    browser.tabs.onUpdated.addListener(onTab); browser.tabs.onRemoved.addListener(onTab); browser.tabs.onCreated.addListener(onTab);
    const livePoll = setInterval(async () => {
      if (document.visibilityState !== "visible" || view !== "episode" || !episode) return;
      if (!sidePanelMode && !followVideo && episodeTab !== "transcript" && episodeTab !== "quiz" && !(episodeTab === "assistant" && assistantTask === "feynman") && !(showRail && effectiveRailTab === "cues")) return;
      liveTime = await syncBilibiliTime();
      if (followVideo && liveTime !== undefined && draftSegments.length) {
        const idx = draftSegments.findLastIndex((s) => (s.start ?? Infinity) <= liveTime!);
        if (idx >= 0 && idx !== activeCueIdx) {
          activeCueIdx = idx;
          void tick().then(() => (document.querySelector(`#cue-${idx}`) || document.querySelector(`#rail-cue-${idx}`))?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
        }
      }
    }, 3000);
    return () => {
      clearTimeout(noticeTimer); clearTimeout(saveTimer); clearTimeout(transcriptSaveTimer); clearInterval(livePoll);
      mq.removeEventListener("change", onMq);
      browser.tabs.onUpdated.removeListener(onTab); browser.tabs.onRemoved.removeListener(onTab); browser.tabs.onCreated.removeListener(onTab);
      wsSubscription?.unsubscribe(); subs.forEach((s) => s.unsubscribe());
      Object.values(assetUrls).forEach(URL.revokeObjectURL);
    };
  });

  function openModal(spec: ModalSpec): Promise<string | null> {
    modalSpec = spec; modalInput = spec.inputValue || ""; modalInput2 = spec.inputValue2 || ""; modalInput3 = spec.inputValue3 || "";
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
  const focusOnMount = (node: HTMLInputElement) => { node.focus(); node.select(); return {}; };

  function enhancePreview(node: HTMLElement) {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a[href^="#time="]') as HTMLAnchorElement | null;
      if (a) { e.preventDefault(); void jumpAt(Number(a.hash.slice(6))); }
    };
    const enhance = () => {
      for (const table of node.querySelectorAll("table")) {
        if (table.parentElement?.classList.contains("table-wrap")) continue;
        const wrap = document.createElement("div"); wrap.className = "table-wrap"; table.before(wrap); wrap.appendChild(table);
      }
      for (const pre of node.querySelectorAll("pre")) {
        if (pre.parentElement?.classList.contains("pre-wrap")) continue;
        const wrap = document.createElement("div"); wrap.className = "pre-wrap"; pre.before(wrap); wrap.appendChild(pre);
        const btn = document.createElement("button"); btn.type = "button"; btn.className = "code-copy"; btn.textContent = "复制";
        btn.onclick = () => void navigator.clipboard.writeText(pre.querySelector("code")?.textContent || pre.textContent || "").then(() => {
          btn.textContent = "已复制"; setTimeout(() => (btn.textContent = "复制"), 1600);
        });
        wrap.appendChild(btn);
      }
    };
    enhance(); node.addEventListener("click", onClick);
    return { update: () => void tick().then(enhance), destroy: () => node.removeEventListener("click", onClick) };
  }

  function extractNearestTime(node: Node | null): number | undefined {
    const host = (node instanceof Element ? node : node?.parentElement)?.closest("li, p, td, blockquote, section, div");
    const link = host?.querySelector<HTMLAnchorElement>('a[href^="#time="]');
    const val = link ? Number(link.hash.slice(6)) : NaN;
    return Number.isFinite(val) ? val : undefined;
  }

  function captureSelection() {
    const sel = window.getSelection(), text = sel?.toString().trim() || "";
    if (text.length < 4 || text.length > 600 || !sel?.rangeCount || !previewElement?.contains(sel.anchorNode)) { selQuote = ""; return; }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    selQuote = text; selStart = extractNearestTime(sel.anchorNode);
    selPos = { x: Math.max(12, Math.min(window.innerWidth - 250, rect.left)), y: Math.max(60, rect.top - 42) };
  }

  async function loadEpisode() {
    const oldId = episode?.id;
    const next = workspace ? await db.episodes.get(workspace.episodeId) : undefined;
    if (oldId && next?.id !== oldId) await flushNote().catch(() => {});
    episode = next;
    if (oldId !== episode?.id) { draftDirty = false; subtitleLanguages = []; subtitleLanguage = ""; editingCueIndex = -1; cueSearch = ""; cueReviewOnly = false; selQuote = ""; activeCueIdx = -1; liveTime = undefined; }
    await loadTranscript();
    if (oldId !== episode?.id) { selectKind(selectedKind); if (episode) { void fetchSubtitle(subtitleLanguage, !transcript, true); if (sidePanelMode) void syncBilibiliTime().then((t) => (liveTime = t)); } }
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
    showRevisions = false; noteRevisions = []; selectedKind = kind; showPreview = true; selQuote = "";
    syncNoteFields(allNotes.find((v) => v.episodeId === episode?.id && v.kind === kind && v.id !== excludeId));
    noteDirty = false;
  }

  function changed() {
    noteDirty = true;
    if (noteJob && isBusy(noteJob.state)) void cancelJob(noteJob);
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
      await openWorkspaceInPlace(loaded.id, undefined, tabId ?? (loaded.bvid === episode?.bvid && loaded.page === episode?.page ? workspace?.tabId : undefined));
      link = ""; changeVideoOpen = false; editorOpen = false; fromLibrary = false; allDueMode = false; view = "episode";
    });
  }

  function toggleEditor() { editorOpen = !editorOpen; if (editorOpen && !draftDirty) cueText = formatCueDraft(draftSegments); }

  function shortcut(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (selQuote) selQuote = "";
      else if (episodePickerOpen) closeDrawer();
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

  async function saveTranscript(source: Transcript["source"], segments: Segment[], validate = false, estimated?: boolean) {
    if (!episode) return;
    clearTimeout(transcriptSaveTimer);
    await run(async () => {
      if (validate && segments.every((i) => i.start !== undefined && i.end !== undefined)) validateCues(segments, episode!.duration);
      const current = draftBaseId ? await db.transcripts.get(draftBaseId) : undefined;
      if (source === "edited" && (current?.updatedAt || 0) !== draftBaseUpdatedAt) throw new Error("字幕源已更新，请重新载入后校对。");
      const now = Date.now(), updateInPlace = source === "edited" && current?.source === "edited";
      const saved: Transcript = {
        id: updateInPlace ? current.id : crypto.randomUUID(), episodeId: episode!.id, source,
        language: source === "platform" ? subtitleLanguage : transcript?.language,
        estimated: estimated ?? (source === "edited" ? false : transcript?.estimated),
        segments, revision: (transcript?.revision || 0) + 1, createdAt: updateInPlace ? current.createdAt : now, updatedAt: now,
      };
      await db.transcripts.put(saved);
      transcript = saved; draftBaseId = saved.id; draftBaseUpdatedAt = now;
      draftSegments = segments.map((s) => ({ ...s })); cueText = formatCueDraft(segments); draftDirty = false;
      message = "文字稿已保存。";
    });
  }

  async function flushTranscript() { if (draftDirty) await saveTranscript("edited", draftSegments); return !draftDirty; }

  function commitCueEdit(idx: number, clearReview = false) {
    const prev = draftSegments[idx];
    if (!prev) { editingCueIndex = -1; return; }
    const text = editingCueIndex === idx ? editingCueValue.trim() || prev.text : prev.text;
    editingCueIndex = -1;
    if (text === prev.text && (!clearReview || !prev.review)) return;
    draftSegments = draftSegments.map((s, i) => (i !== idx ? s : { start: s.start, end: s.end, text, ...(!clearReview && s.review ? { review: s.review } : {}) }));
    draftDirty = true; clearTimeout(transcriptSaveTimer);
    transcriptSaveTimer = setTimeout(() => void saveTranscript("edited", draftSegments, false, transcript?.estimated), 700);
  }

  const confirmAllEstimated = () => saveTranscript("edited", draftSegments.map(({ review, ...s }) => (review?.includes("估算") ? s : { ...s, review })), false, false);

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
      await saveTranscript("edited", draftSegments, timed, false);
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

  const isEpTab = (url: string | undefined, ep: Pick<Episode, "bvid" | "page">) => {
    try { const u = new URL(url || ""); return (u.pathname.includes(ep.bvid) || u.searchParams.get("bvid") === ep.bvid) && Number(u.searchParams.get("p") || 1) === ep.page; } catch { return false; }
  };
  async function matchedBilibiliTab(ep: Pick<Episode, "bvid" | "page">, fallback = workspace?.tabId) {
    try { const t = fallback ? await browser.tabs.get(fallback) : undefined; if (t?.id && isEpTab(t.url, ep)) return t.id; } catch {}
    return (await browser.tabs.query({ url: BILIBILI_MATCHES })).find((t) => isEpTab(t.url, ep))?.id;
  }
  async function tabMsg<T = unknown>(ep: Episode, payload: unknown, tabId?: number): Promise<T | undefined> {
    const id = tabId ?? (await matchedBilibiliTab(ep));
    if (!id) return undefined;
    try { return (await browser.tabs.sendMessage(id, payload)) as T; } catch {
      try {
        await browser.scripting.executeScript({ target: { tabId: id }, files: ["/content-scripts/bilibili.js"] });
        return (await browser.tabs.sendMessage(id, payload)) as T;
      } catch { return undefined; }
    }
  }
  async function syncBilibiliTime(): Promise<number | undefined> {
    const res = episode ? await tabMsg<{ time?: number }>(episode, { type: "time" }) : undefined;
    return typeof res?.time === "number" ? res.time : undefined;
  }

  async function insertStamp(target: "note" | "anno") {
    const sec = await syncBilibiliTime();
    if (sec === undefined) { message = "未找到正在播放当前分集的 B 站标签页。"; return; }
    if (target === "anno" && !annoRaw) { annoDraftTime = sec; return; }
    const stamp = `[${clock(sec)}] `;
    if (target === "anno") { noteAnnotation = noteAnnotation.trim() ? `${noteAnnotation.trimEnd()}\n- [ ] ${stamp}` : `- [ ] ${stamp}`; changed(); return; }
    const pos = noteArea?.selectionStart ?? markdown.length;
    markdown = `${markdown.slice(0, pos)} ${stamp}${markdown.slice(noteArea?.selectionEnd ?? pos)}`;
    changed();
    void tick().then(() => { noteArea?.focus(); noteArea?.setSelectionRange(pos + stamp.length + 1, pos + stamp.length + 1); });
  }

  async function captureFrameToNote() {
    if (!episode) return;
    await run(async () => {
      const res = await tabMsg<{ time: number; dataUrl?: string; cors?: boolean }>(episode!, { type: "capture" });
      if (!res) throw new Error("未找到正在播放当前分集的 B 站标签页。");
      const t = res.time ?? liveTime ?? 0;
      const blob = res.dataUrl ? await (await fetch(res.dataUrl)).blob() : await keyframeBlob(episode!, t);
      if (!blob) throw new Error("未能提取当前画面。");
      markdown = `${markdown.trimEnd()}\n\n![画面 ${clock(t)}](asset:${await addImage(blob)})\n`;
      await writeCurrentNote("done"); noteDirty = false; message = `已截取 ${clock(t)} 画面插入笔记。`;
    });
  }

  const pauseVideo = () => { if (episode) void tabMsg(episode, { type: "pause" }); };

  async function jumpAt(seconds: number, episodeId = episode?.id) {
    const targetEp = episodeId ? await db.episodes.get(episodeId) : episode;
    if (!targetEp || !Number.isFinite(seconds) || seconds < 0 || seconds > targetEp.duration) return;
    if (targetEp.id === episode?.id && draftSegments.length) {
      const idx = draftSegments.findLastIndex((s) => (s.start ?? Infinity) <= seconds);
      if (idx >= 0) { activeCueIdx = idx; void tick().then(() => (document.querySelector(`#rail-cue-${idx}`) || document.querySelector(`#cue-${idx}`))?.scrollIntoView({ block: "nearest", behavior: "smooth" })); }
    }
    const tabId = await matchedBilibiliTab(targetEp, targetEp.id === episode?.id ? workspace?.tabId : undefined);
    if (tabId && await tabMsg(targetEp, { type: "seek", seconds }, tabId)) { await browser.tabs.update(tabId, { active: true }); return; }
    const target = new URL(targetEp.url); target.searchParams.set("t", String(Math.floor(seconds)));
    const created = await browser.tabs.create({ url: target.href });
    if (created.id && targetEp.id === episode?.id && workspace) { await db.workspaces.update(workspace.id, { tabId: created.id }); workspace = await db.workspaces.get(workspace.id); }
  }

  function openDueCards() {
    allDueMode = true;
    view = "due-cards";
  }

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
      const asrConfig = stripKey(settings.asr);
      const completed = jobs.findLast((j) => j.kind === "asr" && j.episodeId === episode!.id && j.state === "done" && JSON.stringify(j.asrConfig) === JSON.stringify(asrConfig));
      if (completed?.resultId && (await db.transcripts.get(completed.resultId)) && !(await confirmAction("重新转写音轨", "当前分集已有相同配置的转写结果，重新转写将生成新版文字稿。确定继续吗？", "重新转写"))) return;
      await db.jobs.add(createJob({ kind: "asr", asrConfig, episodeId: episode!.id }));
      await browser.runtime.sendMessage({ type: "enqueue" });
    });
  }

  async function queueMissingAsr() {
    if (!episode) return;
    await run(async () => {
      if (!settings.asr.url || !settings.asr.model) throw new Error("请先在设置中填写 ASR 服务。");
      const activeAsr = new Set(jobs.filter((j) => j.kind === "asr" && isBusy(j.state)).map((j) => j.episodeId));
      const targets = episode!.pages.filter((p) => { const id = `${episode!.bvid}:${p.cid}`; return !transcriptEpIds.has(id) && !activeAsr.has(id); });
      if (!targets.length) { message = "所有小节已有文字稿或正在转写中。"; return; }
      if (!(await confirmAction("批量转写无字幕小节", `将为 ${targets.length} 个暂无文字稿的小节排队语音转写（请确保本机 ASR 服务可用）。`, `开始转写（${targets.length} 讲）`))) return;
      const asrConfig = stripKey(settings.asr), eps = targets.map((p) => episodeOfPage(episode!, p));
      await db.transaction("rw", db.episodes, db.jobs, async () => {
        await db.episodes.bulkPut(eps);
        await db.jobs.bulkAdd(eps.map((ep) => createJob({ kind: "asr", asrConfig, episodeId: ep.id })));
      });
      await browser.runtime.sendMessage({ type: "enqueue" });
      message = `已排队转写 ${eps.length} 个小节。`;
    });
  }

  async function retryJob(job: Job) {
    const patch: Partial<Job> = { state: "queued", stage: "排队中", error: undefined, ...(job.kind === "note" ? { modelConfig: stripKey(settings.model) } : {}) };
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
    await saveTranscript("file", /\.(srt|vtt)$/i.test(file.name) ? parseSubtitle(text) : [{ text }], false, false);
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

  async function updateNoteMeta(patch: Partial<Note>) {
    if (!(await flushNote()) || !currentNote) return;
    const saved = await saveNote({ ...currentNote, ...patch }, currentNote.revision);
    if (editingNoteId === saved.id) editingRevision = saved.revision;
  }
  async function setMark(mark: Note["mark"]) {
    if (!(await flushNote()) || !currentNote || !episode) return;
    const nextMark = currentNote.mark === mark ? undefined : mark;
    const epNotes = allNotes.filter((n) => n.episodeId === episode!.id);
    await db.transaction("rw", db.notes, async () => {
      for (const n of epNotes) {
        await db.notes.update(n.id, { mark: nextMark, updatedAt: Date.now() });
      }
    });
  }
  function toggleSectionMark(h: string) {
    const cur = currentNote?.sectionMarks?.[h], next = cur === "doubt" ? "ok" : cur === "ok" ? undefined : "doubt";
    const sectionMarks = { ...(currentNote?.sectionMarks || {}) };
    if (next) sectionMarks[h] = next; else delete sectionMarks[h];
    void updateNoteMeta({ sectionMarks });
  }
  const saveAnnos = (items: AnnoItem[]) => { noteAnnotation = serializeAnnotations(items); changed(); };
  function addAnno() {
    if (!annoDraft.trim()) return;
    saveAnnos([...annoItems, { done: false, ...(annoDraftTime !== undefined ? { time: annoDraftTime } : {}), text: annoDraft.trim() }]);
    annoDraft = ""; annoDraftTime = undefined;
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
      await db.jobs.add(createJob({ kind: "note", modelConfig: stripKey(settings.model), episodeId: episode!.id, noteId: note.id, inputRevision: note.revision, mediaOnly }));
      await browser.runtime.sendMessage({ type: "enqueue" });
    });
  }

  async function queueMissingNotes() {
    if (!episode || !(await flushNote()) || !(await flushTranscript())) return;
    await run(async () => {
      if (!hasModel) throw new Error("请先配置生成模型。");
      if (selectedKind === "custom" && !customPrompt.trim()) throw new Error("请先填写自定义要求。");
      const course = episode!, targets = missingEpisodes(course, await db.notes.toArray(), await db.jobs.toArray(), selectedKind);
      if (!targets.length) { message = "没有待生成的小节。"; return; }
      if (!(await confirmAction(`批量生成「${labels[selectedKind]}」`, `将为 ${targets.length} 个尚未完成的小节排队生成「${labels[selectedKind]}」，可能产生模型调用费用。\n\n注意：无平台字幕且未预先转写的小节将自动跳过${settings.model.mode === "omni" ? "（全模态模式除外）" : ""}。`, `开始排队（${targets.length} 讲）`))) return;
      const transcripts: Transcript[] = [], queuedNotes: Note[] = [], queued: Job[] = [], failed: string[] = [];
      let unavailable = 0;
      const modelConfig = stripKey(settings.model);
      for (const target of targets) {
        message = `正在检测第 ${target.page}/${course.pages.length} 讲字幕…`;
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
      message = `已排队 ${queued.length} 讲${unavailable ? `；${unavailable} 讲没有可用文字稿，已跳过` : ""}${failed.length ? `；读取失败：${failed.slice(0, 3).join("、")}` : ""}`;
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
    await run(async () => { const restored = await replaceNote(revision.noteId, { title: revision.title, markdown: revision.markdown }, "已恢复旧版本；恢复前的正文已保存为修订。"); await loadRevisions(restored.id); showRevisions = true; });
  }

  async function applyCandidate(job: Job) {
    if (!job.output || !job.noteId) return;
    await run(async () => { await replaceNote(job.noteId!, { markdown: job.output!, state: "done" }, "候选内容已应用，原笔记已保留为恢复版本。"); await db.jobs.update(job.id, { output: undefined }); });
  }

  async function confirmSettingsLeave() {
    if (!settingsDirty) return true;
    if (await confirmAction("有未保存的设置", "离开设置页不会保存当前修改。确定要离开吗？", "放弃修改并离开", true)) { settings = structuredClone(savedSettings); return true; }
    return false;
  }

  async function navigate(target: View) {
    if (view === target) return;
    if (view === "settings" && !(await confirmSettingsLeave())) return;
    message = ""; if (target !== "episode") fromLibrary = false; if (target !== "due-cards") allDueMode = false; view = target;
  }

  async function checkSettingsPermission(persist = true, service?: "model" | "asr" | "webdav") {
    await saveSettings(settings, persist, service);
    if (persist) savedSettings = structuredClone(settings);
    refreshOrigins();
  }

  const persistSettings = () => run(async () => { message = "正在保存设置；如浏览器询问域名访问权限，请点击“允许”。"; await checkSettingsPermission(true); message = "设置已保存。"; });
  const testModel = () => run(async () => { await checkSettingsPermission(false, "model"); await chat(settings.model, "只回答 OK。", "连接测试", AbortSignal.timeout(15000)); message = "文本模型连接成功。此测试未验证图片、视频或音频能力。"; });
  const testAsr = () => run(async () => { await checkSettingsPermission(false, "asr"); await transcribe({ start: 0, end: 1, from: 0, index: 0, total: 1, padPrev: false, padNext: false, pcm: new Float32Array(16000) }, settings.asr, AbortSignal.timeout(15000)); message = "ASR 音频请求已成功返回。静音样本不验证识别准确率或时间对齐质量。"; });
  const testWebdav = () => run(async () => {
    await checkSettingsPermission(false, "webdav");
    const res = await fetch(settings.webdav.url, { method: "HEAD", headers: { Authorization: authorization(settings.webdav) } });
    if (!res.ok && res.status !== 404) throw new Error(`WebDAV 连接失败：HTTP ${res.status}`);
    message = "WebDAV 路径可访问。此测试未验证条件写入；首次同步会进一步检查 ETag。";
  });

  async function restoreSnapshot(snapshot: string) {
    if (!(await confirmAction("恢复快照", "将使用选定快照替换本机学习数据；替换前会自动生成一份本机恢复点。", "确认替换", true))) return;
    await run(async () => { await importSnapshot(validateSnapshot(JSON.parse(snapshot)), true); notifyBadge(); message = "快照已恢复；替换前的本机数据已保留为恢复点。"; });
  }

  async function restoreLatestRevision() {
    if (!(await confirmAction("恢复最近被覆盖的笔记", "将恢复最近一次被修改或覆盖的笔记正文，当前正文会保留为修订历史。", "恢复"))) return;
    await run(async () => {
      const revision = await db.revisions.orderBy("createdAt").last(), note = revision && await db.notes.get(revision.noteId);
      if (!revision || !note || note.deleted) throw new Error("没有可恢复的笔记版本。");
      if (noteDirty && editingNoteId === note.id) throw new Error("请先保存当前编辑，再恢复这篇笔记。");
      await saveNote({ ...note, title: revision.title, markdown: revision.markdown }, note.revision);
      message = "已恢复最近覆盖的笔记；原内容已保留为修订。";
    });
  }

  const exportBackup = () => run(async () => download(`KeJi-Note-备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await capture()), "application/json;charset=utf-8"));
  async function importBackup(file: File | undefined) {
    if (!file) return;
    await run(async () => { if (file.size > 200_000_000) throw new Error("备份超过 200 MB，无法导入。"); await importSnapshot(validateSnapshot(JSON.parse(await file.text()))); notifyBadge(); message = "备份已按更新时间合并导入；导入前状态已保存为恢复点。"; });
  }
  const syncNow = (dir: "both" | "pull" | "upload") => run(async () => { await checkSettingsPermission(false, "webdav"); message = await syncWebdav(settings.webdav, dir); notifyBadge(); });

  async function clearMediaCache() {
    if (!(await confirmAction("清理媒体缓存", `将删除 ${formatBytes(mediaStats.total)} 的音视频与关键帧缓存；文字稿、笔记、批注和图片均不会删除。`, "确认清理", true))) return;
    await run(async () => { await db.assets.filter((item) => !!item.mediaType).delete(); message = "媒体缓存已清理。"; });
  }

  async function openEpisodeTarget(
    ep: Episode,
    kind?: NoteKind,
    tab: EpisodeTab = "notes",
    markFromLibrary = true,
  ) {
    if (!(await flushNote()) || !(await flushTranscript())) return;
    await db.episodes.put(ep);
    fromLibrary = markFromLibrary;
    allDueMode = false;
    episodeTab = tab;
    view = "episode";
    await openWorkspaceInPlace(ep.id, kind);
  }

  async function renameLibraryNote(note: Note) {
    const ans = await openModal({
      title: "重命名笔记",
      inputLabel: "笔记标题",
      inputValue: note.title,
      actions: [
        { value: "cancel", label: "取消", kind: "secondary" },
        { value: "ok", label: "保存", kind: "primary" },
      ],
    });
    const name = modalInput.trim();
    if (ans !== "ok" || !name || name === note.title) return;
    await run(async () => {
      const saved = await saveNote({ ...note, title: name }, note.revision);
      if (editingNoteId === saved.id) {
        title = name;
        editingRevision = saved.revision;
      }
      message = "笔记标题已更新。";
    });
  }

  async function deleteLibraryNote(note: Note) {
    if (!(await confirmAction("删除笔记", `确定删除“${note.title}”？删除后可通过备份恢复。`, "删除", true))) return;
    await run(async () => {
      await saveNote({ ...note, deleted: true }, note.revision);
      if (editingNoteId === note.id) selectKind(note.kind, note.id);
      message = "笔记已删除。";
    });
  }

  async function deleteEpisodeNotes(ep: Episode, epNotes: Note[]) {
    const promptBody = epNotes.length > 1
      ? `将删除 P${ep.page} · ${ep.title} 的 ${epNotes.length} 篇笔记；删除后可通过备份恢复。`
      : `确定删除“${epNotes[0]?.title || ep.title}”？删除后可通过备份恢复。`;
    if (!(await confirmAction("删除本讲笔记", promptBody, "删除", true))) return;
    await run(async () => {
      await db.transaction("rw", db.notes, async () => {
        for (const n of epNotes) await saveNote({ ...n, deleted: true }, n.revision);
      });
      if (episode?.id === ep.id) selectKind(selectedKind, editingNoteId);
      message = "本讲笔记已删除。";
    });
  }

  async function draftCardModal(front: string, back: string, start?: number, sourceId?: string) {
    if (!episode) return;
    const ans = await openModal({
      title: "制作记忆闪卡", inputLabel: "正面问题", inputValue: front,
      inputLabel2: "背面答案", inputValue2: back,
      inputLabel3: "关联视频时间点（可选，如 12:30）", inputValue3: start !== undefined ? clock(start) : "",
      actions: [{ value: "cancel", label: "取消", kind: "secondary" }, { value: "ok", label: "保存闪卡", kind: "primary" }],
    });
    if (ans !== "ok" || !modalInput.trim() || !modalInput2.trim()) return;
    await createCard(episode.id, modalInput, modalInput2, parseClock(modalInput3), settings.study.retention, sourceId);
    notifyBadge(); message = "已加入本讲闪卡。";
  }

  async function createCardFromSelection() {
    if (!episode || !selQuote) return;
    const q = selQuote, s = selStart; selQuote = "";
    await draftCardModal(`请解释：${q.slice(0, 60)}${q.length > 60 ? "…" : ""}`, q, s);
  }

  async function quickBookmark() {
    const sec = liveTime ?? (await syncBilibiliTime()) ?? 0;
    const ans = await openModal({
      title: `在 ${clock(sec)} 标疑点 / 记批注`, inputLabel: "疑问或关键要点",
      actions: [{ value: "cancel", label: "取消", kind: "secondary" }, { value: "ok", label: "存入批注", kind: "primary" }],
    });
    if (ans === "ok" && modalInput.trim()) await saveToAnnotation(`- [ ] [${clock(sec)}] ${modalInput.trim()}`);
  }

  async function saveToAnnotation(text: string) {
    const clean = text.replace(/^#+\s*/gm, "").replace(/^>\s*/gm, "").replace(/\s*\n+\s*/g, " ").trim();
    const line = /^-\s*\[[ xX]\]/.test(text.trim()) ? text.trim() : `- [ ] ${clean}`;
    noteAnnotation = noteAnnotation.trim() ? `${noteAnnotation.trimEnd()}\n${line}` : line;
    if (sidePanelMode) noteEditorOpen = true;
    else { railOpen = true; railTab = "notes"; }
    await writeCurrentNote("done");
    message = "已存入笔记批注。";
  }

  async function confirmCardsMode(): Promise<"append" | "replace" | null> {
    const ans = await openModal({
      title: "重新生成闪卡", body: "本讲已有闪卡与学习进度。你可以保留旧卡片并在后面追加新卡，或覆盖清空旧进度。",
      actions: [{ value: "cancel", label: "取消", kind: "secondary" }, { value: "replace", label: "覆盖清空旧进度", kind: "danger-btn" }, { value: "append", label: "追加新卡（推荐）", kind: "primary" }],
    });
    return ans === "append" || ans === "replace" ? ans : null;
  }

  function buildQuery() {
    const p = new URLSearchParams();
    if (workspace) { p.set("workspace", workspace.id); p.set("kind", selectedKind); p.set("tab", episodeTab); if (fromLibrary) p.set("from", "library"); }
    if (view !== "episode") p.set("view", view);
    if (view === "settings") p.set("group", settingsGroup);
    const s = p.toString();
    return s ? `?${s}` : "";
  }

  async function expand() {
    if ((noteDirty && !(await flushNote())) || (draftDirty && !(await flushTranscript()))) return;
    await run(async () => { await browser.runtime.sendMessage({ type: "openWorkspace", query: buildQuery() }); window.close(); });
  }

  async function openSidePanel() {
    if (!episode || !workspace) return;
    const tabId = await matchedBilibiliTab(episode);
    if (!tabId) {
      if (await confirmAction("未找到对应视频标签页", "当前浏览器未打开本讲 B 站播放页，是否立即打开原视频？", "打开原视频")) {
        await browser.tabs.create({ url: episode.url });
      }
      return;
    }
    const opening = browser.sidePanel.setOptions({ tabId, path: `sidepanel.html${buildQuery()}`, enabled: true });
    const opened = browser.sidePanel.open({ tabId });
    void browser.tabs.update(tabId, { active: true });
    await run(async () => {
      await opening;
      await opened;
    });
  }

  function updateScrollHeading() {
    if (!previewElement || !headings.length) return;
    const els = [...previewElement.querySelectorAll("h1,h2,h3")];
    let cur = 0;
    for (let i = 0; i < els.length; i += 1) if (els[i]!.getBoundingClientRect().top <= 130) cur = i;
    activeHeadingIdx = cur;
  }
</script>

<svelte:head><title>KeJi Note · 学习工作区</title></svelte:head>
<svelte:window
  bind:scrollY
  onscroll={() => { updateScrollHeading(); selQuote = ""; }}
  onkeydown={shortcut}
  onclick={(event) => {
    const target = event.target as HTMLElement;
    for (const open of document.querySelectorAll("details.menu[open]")) {
      if (!open.contains(target) || target.closest(".menu-panel a, .menu-panel button:not(.sec-mark), .menu-panel input[type='file']")) {
        open.removeAttribute("open");
      }
    }
    if (episodePickerOpen && !episodeDrawer?.contains(target) && !target.closest('[aria-controls="episode-list"]')) closeDrawer();
    if (selQuote && !target.closest(".sel-pop") && !previewElement?.contains(target)) selQuote = "";
  }}
  onbeforeunload={(event) => { if (settingsDirty) { event.preventDefault(); event.returnValue = ""; } }}
/>

<dialog bind:this={modalEl} class="modal" onclose={() => { if (modalResolve) { modalResolve(null); modalResolve = undefined; modalSpec = null; } }}>
  {#if modalSpec}
    <h2>{modalSpec.title}</h2>
    {#if modalSpec.body}<p class="modal-body">{modalSpec.body}</p>{/if}
    {#if modalSpec.inputLabel}
      <div class="fields" style="margin:12px 0 16px">
        <label for="modal-input">{modalSpec.inputLabel}<input id="modal-input" name="modal-input" bind:value={modalInput} /></label>
        {#if modalSpec.inputLabel2}<label for="modal-input-2">{modalSpec.inputLabel2}<textarea id="modal-input-2" rows="3" bind:value={modalInput2}></textarea></label>{/if}
        {#if modalSpec.inputLabel3}<label for="modal-input-3">{modalSpec.inputLabel3}<input id="modal-input-3" name="modal-input-3" bind:value={modalInput3} /></label>{/if}
      </div>
    {/if}
    <div class="actions">{#each modalSpec.actions as act}<button type="button" class={act.kind || "secondary"} onclick={() => closeModal(act.value)}>{act.label}</button>{/each}</div>
  {/if}
</dialog>

{#snippet taskMenu(showLabel: boolean)}
  {#if activeJobs.length || failedJobs.length}
    <details class="menu" use:clampMenu>
      <summary class="ghost btn-sm" aria-label="后台任务队列">{@html icon("tasks", 14)}{#if showLabel} 任务{/if}{#if activeJobs.length}<span class="badge-count">{activeJobs.length}</span>{/if}</summary>
      <div class="menu-panel" style="min-width:250px">
        {#each [...activeJobs, ...failedJobs] as j (j.id)}
          {@const ep = allEpisodes.find((e) => e.id === j.episodeId)}
          <div class="task-row">
            <div class="task-row-head"><strong>{ep ? `P${ep.page} · ${ep.title}` : j.kind}</strong>{#if isBusy(j.state)}<button class="ghost btn-sm danger" onclick={() => cancelJob(j)}>取消</button>{:else}<button class="ghost btn-sm" onclick={() => retryJob(j)}>重试</button>{/if}</div>
            <span class="hint">{j.stage}</span>
          </div>
        {/each}
      </div>
    </details>
  {/if}
{/snippet}

{#snippet mediaMenuItems()}
  <button disabled={busy} onclick={() => saveMedia("audio")}>{@html icon("download", 14)} 下载纯音轨 (.m4a)</button>
  {#if !sidePanelMode}<button disabled={busy} onclick={() => saveMedia("video")}>{@html icon("download", 14)} 下载纯画面 (.mp4)</button>{/if}
  <button disabled={busy} onclick={() => saveMedia("combined")}>{@html icon("download", 14)} 下载音画视频 (.mp4)</button>
{/snippet}

{#snippet noteExportItems()}
  <button onclick={() => download(`${title || "笔记"}.md`, markdown, "text/markdown;charset=utf-8")}>下载 Markdown (.md)</button>
  <button onclick={exportCurrentZip}>Markdown 资源包 (.zip)</button>
{/snippet}

{#snippet kindSelect()}
  <select
    id="sidepanel-note-kind"
    name="sidepanel-note-kind"
    aria-label="笔记形式"
    value={selectedKind}
    onchange={(e) => void switchKind(e.currentTarget.value as NoteKind)}
    style="width:auto;min-height:var(--h-sm);padding:2px 6px;font-size:12.5px"
  >
    {#each Object.entries(labels) as [k, l]}
      <option value={k}>{l}</option>
    {/each}
  </select>
{/snippet}

{#snippet kindPills()}
  <div class="kind-pills" role="group" aria-label="笔记形式">
    {#each Object.entries(labels) as [kind, label]}
      {@const kNote = notes.find((n) => n.kind === kind)}
      {@const dotCls = kNote ? (isNoteComplete(kNote) ? "done" : isBusy(kNote.state) ? "active" : "error") : ""}
      <button
        class="kind-pill"
        class:active={selectedKind === kind}
        aria-pressed={selectedKind === kind}
        title={descriptions[kind as NoteKind]}
        onclick={() => switchKind(kind as NoteKind)}
      >
        {#if dotCls}<span class="dot {dotCls}" aria-hidden="true"></span>{/if}{label}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet customPromptBox()}
  {#if selectedKind === "custom"}
    <div class="panel fields">
      <label for="custom-prompt">
        自定义要求
        <textarea id="custom-prompt" name="custom-prompt" rows="3" bind:value={customPrompt} oninput={changed} placeholder="说明你希望如何整理这讲视频"></textarea>
      </label>
    </div>
  {/if}
{/snippet}

{#snippet openTabChips(prefix: string)}
  {#if openTabs.length}
    <div class="toolbar" class:open-tabs-bar={!prefix}>
      <span class="hint">{prefix || "已打开的 B 站视频，点击直接载入："}</span>
      {#each openTabs as tab}
        <button type="button" class="open-tab-chip" title={tab.url} onclick={() => { link = tab.url; void openLink(tab.id); }}>
          {tab.title}
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet presetBar(presets: readonly (readonly [string, string, string])[], target: "model" | "asr")}
  <div class="toolbar">
    <span class="hint">快速预设：</span>
    {#each presets as [name, url, model]}
      <button
        type="button"
        class="open-tab-chip"
        onclick={() => {
          settings[target].url = url;
          settings[target].model = model;
        }}
      >
        {name}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet themeBtn()}
  <button
    class="icon-btn"
    aria-label="切换明暗主题"
    title={`切换${resolvedDark ? "浅色" : "深色"}主题`}
    onclick={() => applyTheme(resolvedDark ? "light" : "dark")}
  >
    {@html icon(resolvedDark ? "sun" : "moon", 15)}
  </button>
{/snippet}

{#snippet banner(title: string, desc: string, label: string, cls: string, onclick: () => void)}
  <aside class="onboarding" role="note">
    <div><strong>{title}</strong><span>{desc}</span></div>
    <button class="{cls} btn-sm" {onclick}>{label}</button>
  </aside>
{/snippet}

{#snippet annotationPanel()}
  <div class="toolbar" style="justify-content:space-between;margin-bottom:6px">
    <span class="hint">{annoItems.length ? `待解决 ${openAnnoCount}/${annoItems.length}` : "暂无批注"}</span>
    <button type="button" class="ghost btn-sm" onclick={() => (annoRaw = !annoRaw)}>
      {annoRaw ? "清单" : "源码"}
    </button>
  </div>
  {#if annoRaw}
    <textarea
      id="anno-raw"
      name="anno-raw"
      aria-label="批注源码"
      rows="5"
      bind:value={noteAnnotation}
      oninput={changed}
      placeholder="记下学习疑问、踩坑记录或时间戳心得…"
    ></textarea>
  {:else}
    {#if annoItems.length}
      <div class="anno-list">
        {#each annoItems as item, idx}
          <div class="anno-row" class:is-done={item.done}>
            <input
              id={`anno-done-${idx}`}
              name="anno-done"
              type="checkbox"
              checked={item.done}
              aria-label="标记已解决"
              onchange={() => saveAnnos(annoItems.map((x, i) => (i === idx ? { ...x, done: !x.done } : x)))}
            />
            {#if item.time !== undefined}
              <button type="button" class="cue-time" onclick={() => jumpAt(item.time!)}>{clock(item.time)}</button>
            {/if}
            <span class="anno-text">{item.text}</span>
            <button
              type="button"
              class="icon-btn"
              aria-label="删除批注"
              onclick={() => saveAnnos(annoItems.filter((_, i) => i !== idx))}
            >
              ×
            </button>
          </div>
        {/each}
      </div>
    {/if}
    <form class="anno-add" onsubmit={(e) => { e.preventDefault(); addAnno(); }}>
      <input
        id="anno-draft"
        name="anno-draft"
        aria-label="新增批注"
        bind:value={annoDraft}
        placeholder={annoDraftTime !== undefined ? `[${clock(annoDraftTime)}] 输入疑问或要点…` : "记录疑问或要点…"}
        style="min-height:var(--h-sm)"
      />
      <button type="button" class="ghost btn-sm" title="插入当前视频时间" onclick={() => insertStamp("anno")}>
        {annoDraftTime !== undefined ? clock(annoDraftTime) : "时间"}
      </button>
      <button class="secondary btn-sm" disabled={!annoDraft.trim()}>添加</button>
    </form>
  {/if}
{/snippet}

<div class="shell" class:sidepanel={sidePanelMode}>
  <aside>
    <div class="brand">
      <img class="mark" src="/icon/48.png" alt="" />
      <span><strong>KeJi Note</strong><small>课记 · 让知识留下来</small></span>
    </div>
    <nav aria-label="主导航">
      <button class="nav-btn" class:active={view === "episode"} onclick={() => navigate("episode")}>
        {@html icon("note")} <span>{sidePanelMode ? "课程" : "当前课程"}</span>
      </button>
      <button class="nav-btn" class:active={view === "library"} onclick={() => navigate("library")}>
        {@html icon("library")} <span>课程库</span>
      </button>
      <button class="nav-btn" class:active={view === "due-cards"} onclick={openDueCards}>
        {@html icon("cards")} <span>{sidePanelMode ? "复习" : "待复习"}</span>
        {#if dueCardCount}<span class="badge-count" title="到期闪卡">{dueCardCount}</span>{/if}
      </button>
      <button class="nav-btn nav-spacer" class:active={view === "settings"} onclick={() => navigate("settings")}>
        {@html icon("settings")} <span>设置</span>
      </button>
    </nav>
    {#if sidePanelMode}
      <div class="toolbar sidepanel-tools">
        {@render taskMenu(false)} {@render themeBtn()}
        <button
          class="ghost btn-sm"
          onclick={async () => {
            if (view === "settings" && settingsDirty && !(await confirmSettingsLeave())) return;
            void expand();
          }}
        >
          {@html icon("expand", 14)} 全屏
        </button>
      </div>
    {:else}
      <small class="sidebar-note">数据与笔记仅存本机</small>
    {/if}
  </aside>

  <div class="main">
    {#if !sidePanelMode}
      <header>
        <div class="header-left">
          {#if view === "episode" && fromLibrary && episode}
            <button class="ghost btn-sm" onclick={() => { fromLibrary = false; allDueMode = false; view = "library"; }}>
              {@html icon("back", 14)} 课程库
            </button>
          {/if}
          <span class="header-title">
            {view === "settings"
              ? "设置"
              : view === "library"
                ? "课程库"
                : view === "due-cards"
                  ? "待复习闪卡"
                  : episode
                    ? episode.courseTitle
                    : "当前课程"}
          </span>
        </div>
        <div class="toolbar">
          {@render taskMenu(true)} {@render themeBtn()}
          {#if view === "episode" && episode}
            <button class="ghost btn-sm" onclick={openSidePanel}>
              {@html icon("sidebar", 14)} 侧边栏
            </button>
          {/if}
        </div>
      </header>
    {/if}

    <main>
      {#if message}
        <div class="notice" class:notice-error={isErrorText(message)} role={isErrorText(message) ? "alert" : "status"}>
          <span>{message}</span>
          <button class="icon-btn" aria-label="关闭提示" onclick={() => (message = "")}>{@html icon("close", 14)}</button>
        </div>
      {/if}

      {#if view === "episode" && !episode}
        <div class="page-wrap">
          {#if settingsLoaded && !hasModel}{@render banner("尚未配置笔记模型连接", "先填写模型 API 地址和模型名称，即可开始整理课程笔记。", "去配置模型 →", "secondary", () => navigate("settings"))}{/if}
          {#if dueCardCount}{@render banner(`今日有 ${dueCardCount} 张记忆闪卡待复习${todayReviews ? `（今日已复习 ${todayReviews} 张）` : ""}`, "趁记忆窗口尚未遗忘，先花几分钟复习巩固已学知识。", "立即复习 →", "primary", openDueCards)}
          {:else if activeCards.length}{@render banner(`今日到期闪卡已清零 · 今日已复习 ${todayReviews} 张`, `共 ${activeCards.length} 张有效闪卡，下次最早到期：${new Date(nextAnyDueAt).toLocaleString("zh-CN")}`, "查看笔记库 →", "secondary", () => navigate("library"))}{/if}
          <section class="empty">
            <h2>从一段 B 站课程开始</h2>
            <p class="hint">生成带时间戳、关键帧画面、随堂自测与记忆闪卡的结构化笔记。</p>
            <ol class="steps" aria-label="生成笔记的步骤">
              <li><span>01</span>载入视频</li><li><span>02</span>{settings.model.mode === "omni" ? "准备素材" : "准备文字稿"}</li><li><span>03</span>生成笔记</li>
            </ol>
            <form onsubmit={(e) => { e.preventDefault(); void openLink(); }}>
              <label for="video-url" style="font-weight:600">B 站视频链接或 BV 号</label>
              <div class="toolbar">
                <input id="video-url" name="video-url" type="text" bind:value={link} placeholder="粘贴 B 站链接、b23.tv 短链或 BV 号…" required />
                <button class="primary btn-lg" disabled={busy || !link.trim()}>{busy ? "正在载入…" : "载入视频"}</button>
              </div>
              <small class="hint">也可在 B 站播放页点击浏览器工具栏「KeJi Note」图标自动载入。</small>
            </form>
            {@render openTabChips("")}
          </section>
          {#if recentEpisodes.length}
            <div class="toolbar" style="justify-content:space-between;margin-top:24px">
              <h2>最近学习</h2>
              <button class="ghost btn-sm" onclick={() => navigate("library")}>进入课程库 →</button>
            </div>
            <div class="list" style="margin-top:10px">
              {#each recentEpisodes as item (item.primary.episodeId)}
                <div class="library-row">
                  <button
                    onclick={() =>
                      item.ep
                        ? void openEpisodeTarget(item.ep, item.primary.kind, "notes", true)
                        : void openWorkspaceInPlace(item.primary.episodeId, item.primary.kind)}
                  >
                    <span>
                      <strong>
                        {item.ep?.title || item.primary.title}
                        {#each item.notes as n}
                          <span class="kind-tag">{labels[n.kind]}</span>
                        {/each}
                      </strong>
                      <small>
                        {item.ep ? `${item.ep.courseTitle} · ` : ""}{noteStatusText(item.primary)} · {new Date(item.latest).toLocaleDateString("zh-CN")}
                      </small>
                    </span>
                    <span class="hint row-action">打开 →</span>
                  </button>
                </div>
              {/each}
            </div>
          {/if}
        </div>

      {:else if view === "episode" && episode}
        <div class="episode-wrap">
          <div class="course-head">
            <div class="course-head-main">
              <h1>{episode.title}</h1>
              {#if !sidePanelMode}
                <span class="hint">{episode.pages.length > 1 ? `第 ${episode.page}/${episode.pages.length} 讲 · ` : ""}{clock(episode.duration)}</span>
              {/if}
            </div>
            <div class="course-head-side">
              <div class="toolbar">
                {#if !sidePanelMode}
                  <a class="ghost btn-sm" href={episode.url} target="_blank" rel="noopener noreferrer">
                    原视频 {@html icon("external", 13)}
                  </a>
                {/if}
                <details class="menu" use:clampMenu>
                  <summary class="icon-btn" aria-label="分集与视频操作">{@html icon("more", 15)}</summary>
                  <div class="menu-panel">
                    {#if sidePanelMode}
                      <a href={episode.url} target="_blank" rel="noopener noreferrer">
                        打开原视频 {@html icon("external", 13)}
                      </a>
                    {/if}
                    <button onclick={() => { link = episode!.url; changeVideoOpen = !changeVideoOpen; }}>更换视频链接</button>
                    <div class="menu-sep"></div>
                    {@render mediaMenuItems()}
                  </div>
                </details>
              </div>
              {#if episode.pages.length > 1}
                <div class="page-select" role="group" aria-label="切换课程选集">
                  <button disabled={busy || episode.page <= 1} onclick={() => selectPage(episode!.page - 1)} aria-label="上一讲" title="上一讲">‹</button>
                  <button aria-expanded={episodePickerOpen} aria-controls="episode-list" onclick={openDrawer}>
                    {sidePanelMode ? `${episode.page}/${episode.pages.length}` : `选集 ${episode.page}/${episode.pages.length}`}
                  </button>
                  <button disabled={busy || episode.page >= episode.pages.length} onclick={() => selectPage(episode!.page + 1)} aria-label="下一讲" title="下一讲">›</button>
                </div>
              {/if}
            </div>
          </div>

          {#if liveTime !== undefined && (sidePanelMode || episodeTab === "quiz" || (episodeTab === "assistant" && assistantTask === "feynman"))}
            <div class="companion-bar">
              <span class="hint">播放 {clock(liveTime)}</span>
              {#if sidePanelMode}
                <button class="ghost btn-sm" aria-pressed={followVideo} onclick={() => { followVideo = !followVideo; if (followVideo) episodeTab = "transcript"; }}>跟随</button>
                <button class="ghost btn-sm" onclick={quickBookmark}>标疑点</button>
                <button class="ghost btn-sm" disabled={busy} onclick={captureFrameToNote}>截画面</button>
              {/if}
              {#if episodeTab === "quiz" || (episodeTab === "assistant" && assistantTask === "feynman")}<button class="ghost btn-sm muted" onclick={pauseVideo}>暂停视频</button>{/if}
            </div>
          {/if}

          {#if changeVideoOpen}
            <form class="video-loader" onsubmit={(e) => { e.preventDefault(); void openLink(); }}>
              <label for="change-video-url" style="font-weight:500">B 站视频链接或 BV 号</label>
              <div class="toolbar">
                <input id="change-video-url" name="change-video-url" type="text" bind:value={link} placeholder="粘贴 B 站链接、b23.tv 短链或 BV 号…" required disabled={busy} style="flex:1 1 240px" />
                <button class="primary btn-sm" disabled={busy}>{busy ? "载入中…" : "载入"}</button>
                <button class="secondary btn-sm" type="button" disabled={busy} onclick={() => { changeVideoOpen = false; document.querySelector<HTMLButtonElement>("#change-video-trigger")?.focus(); }}>取消</button>
              </div>
              {@render openTabChips("已打开：")}
            </form>
          {/if}

          {#if episode.pages.length > 1 && episodePickerOpen}
            {@const courseOrg = new Set(allNotes.filter((n) => isNoteComplete(n) && allEpisodes.find((e) => e.id === n.episodeId)?.bvid === episode?.bvid).map((n) => n.episodeId)).size}
            {@const courseMastered = episode.pages.filter((p) => isEpisodeMastered(`${episode!.bvid}:${p.cid}`, allNotes, allQuizzes)).length}
            {@const pendingEpisodes = missingEpisodes(episode, allNotes, jobs, selectedKind)}
            {@const readyNoteEpisodes = settings.model.mode === "omni" ? pendingEpisodes : pendingEpisodes.filter((p) => transcriptEpIds.has(p.id))}
            {@const missingAsrCount = episode.pages.filter((p) => !transcriptEpIds.has(`${episode!.bvid}:${p.cid}`)).length}
            <div class="drawer-backdrop" aria-hidden="true" onclick={closeDrawer}></div>
            <aside bind:this={episodeDrawer} id="episode-list" class="course-drawer" aria-label="课程选集">
              <div class="course-drawer-header">
                <div class="course-drawer-top">
                  <span class="hint">课程选集</span>
                  <button class="icon-btn" aria-label="关闭课程选集" onclick={closeDrawer}>{@html icon("close", 15)}</button>
                </div>
                <h2>{episode.courseTitle}</h2>
                <span class="hint">共 {episode.pages.length} 讲 · 已整理 {courseOrg} 讲 · 已掌握 {courseMastered} 讲</span>
                <div class="progress-bar" aria-hidden="true">
                  <span style:width={`${Math.round((courseOrg / episode.pages.length) * 100)}%`}></span>
                </div>
                <div class="toolbar">
                  <button
                    class="secondary btn-sm"
                    style="flex:1"
                    title={!readyNoteEpisodes.length && pendingEpisodes.length ? "剩余讲次暂无文字稿，请先点击批量转写" : undefined}
                    disabled={busy || !readyNoteEpisodes.length || !hasModel || (selectedKind === "custom" && !customPrompt.trim())}
                    onclick={queueMissingNotes}
                  >
                    批量生成{labels[selectedKind]}（{readyNoteEpisodes.length}）
                  </button>
                  {#if missingAsrCount}
                    <button class="secondary btn-sm" disabled={busy} onclick={queueMissingAsr}>
                      批量转写（{missingAsrCount}）
                    </button>
                  {/if}
                </div>
                <input id="episode-search" name="episode-search" aria-label="搜索选集" bind:value={episodeSearch} placeholder="搜索集数或小节标题…" />
              </div>
              <div class="course-drawer-list">
                {#each episode.pages.filter((p) => `${p.page} ${p.title}`.toLowerCase().includes(episodeSearch.trim().toLowerCase())) as page}
                  {@const epId = `${episode.bvid}:${page.cid}`}
                  {@const epNotes = allNotes.filter((n) => n.episodeId === epId)}
                  {@const epDue = activeCards.filter((c) => c.episodeId === epId && c.dueAt <= Date.now()).length}
                  {@const statusLabel = isEpisodeMastered(epId, allNotes, allQuizzes) ? " · 已掌握" : epNotes.some(isNoteComplete) ? " · 已整理" : epNotes.some((n) => isBusy(n.state)) ? " · 生成中" : ""}
                  <button
                    class:active={page.page === episode.page}
                    aria-current={page.page === episode.page ? "true" : undefined}
                    disabled={busy}
                    onclick={() => {
                      closeDrawer();
                      if (page.page !== episode!.page) void selectPage(page.page);
                    }}
                  >
                    <span class="episode-number">{String(page.page).padStart(2, "0")}</span>
                    <span class="episode-copy">
                      <strong>{page.title.replace(/^\d+[.\s·]+/, "")}</strong>
                      <small>
                        {clock(page.duration)}{statusLabel}{page.page === episode.page ? " · 当前" : ""}{transcriptEpIds.has(epId) ? (epNotes.some(isNoteComplete) ? "" : " · 有文字稿") : " · 待转写"}{epDue ? ` · ${epDue}卡到期` : ""}
                      </small>
                    </span>
                  </button>
                {:else}
                  <p class="hint">没有匹配的分集。</p>
                {/each}
              </div>
            </aside>
          {/if}

          <div class="tabs" role="tablist" aria-label="学习功能区">
            <button role="tab" aria-selected={episodeTab === "notes"} class:active={episodeTab === "notes"} onclick={() => (episodeTab = "notes")}>笔记</button>
            <button role="tab" aria-selected={episodeTab === "transcript"} class:active={episodeTab === "transcript"} onclick={() => (episodeTab = "transcript")}>{sidePanelMode ? "字幕" : "字幕与文字稿"} {transcript ? `(${transcript.segments.length})` : "(无)"}</button>
            <button role="tab" aria-selected={episodeTab === "assistant"} class:active={episodeTab === "assistant"} onclick={() => { assistantTask = "ask"; episodeTab = "assistant"; }}>{sidePanelMode ? "助教" : "AI 助教"}</button>
            <button role="tab" aria-selected={episodeTab === "quiz"} class:active={episodeTab === "quiz"} onclick={() => (episodeTab = "quiz")}>{sidePanelMode ? "自测" : "随堂自测"}</button>
            <button role="tab" aria-selected={episodeTab === "cards"} class:active={episodeTab === "cards"} onclick={() => (episodeTab = "cards")}>{sidePanelMode ? "闪卡" : "记忆闪卡"} {currentDueCount ? `(${currentDueCount})` : ""}</button>
          </div>

          {#if episodeTab === "notes"}
            {#if !markdown.trim() && showPreview && !isBusy(noteJob?.state)}
              {#if !sidePanelMode}
                <div class="note-toolbar">{@render kindPills()}</div>
              {/if}
              {@render customPromptBox()}
              <div class="panel">
                {#if sidePanelMode}<div class="toolbar" style="margin-bottom:10px">{@render kindSelect()}</div>{/if}
                <p style="margin:0 0 10px">还没有{labels[selectedKind]}。{descriptions[selectedKind]}，生成后支持随时编辑与复习。</p>
                <div class="checklist">
                  <div class="check-item">
                    <span>模型连接：{hasModel ? "已配置" : "未配置"}</span>
                    {#if !hasModel}<button class="ghost btn-sm" onclick={() => navigate("settings")}>去配置模型</button>{/if}
                  </div>
                  <div class="check-item">
                    <span>
                      素材准备：{transcript ? `已就绪（${transcript.segments.length} 条）` : settings.model.mode === "omni" ? "全模态直读音视频" : "暂无文字稿"}
                    </span>
                    {#if !transcript && settings.model.mode !== "omni"}
                      <button class="ghost btn-sm" onclick={() => (episodeTab = "transcript")}>去准备文字稿</button>
                    {/if}
                  </div>
                  {#if selectedKind === "custom"}
                    <div class="check-item"><span>自定义要求：{customPrompt.trim() ? "已填写" : "请先在上方填写要求"}</span></div>
                  {/if}
                </div>
                <div class="toolbar">
                  {#if noteJob && ["partial", "failed", "interrupted"].includes(noteJob.state)}
                    <button class="primary" disabled={busy} onclick={() => retryJob(noteJob!)}>
                      从断点继续重试{noteJob.completed ? `（已保留 ${noteJob.completed}/${noteJob.total || noteJob.completed}）` : ""}
                    </button>
                    <button class="secondary" disabled={busy || !canQueueNote} onclick={() => queueNote()}>重新生成</button>
                  {:else}
                    <button class="primary" disabled={busy || !canQueueNote} onclick={() => queueNote()}>生成{labels[selectedKind]}</button>
                  {/if}
                  <button class="secondary" onclick={() => (showPreview = false)}>手动编辑</button>
                </div>
              </div>
            {:else}
              <div class="note-toolbar">
                {#if sidePanelMode}
                  {@render kindSelect()}
                {:else}
                  {@render kindPills()}
                {/if}

                <div class="note-toolbar-actions">
                  {#if currentNote}
                    <details class="menu" use:clampMenu>
                      <summary class="secondary btn-sm" class:is-marked={!!currentNote.mark}>
                        {@html icon("tag", 14)} {currentNote.mark ? markLabels[currentNote.mark] : "标记"}
                      </summary>
                      <div class="menu-panel">
                        {#each [["star", "重点", "star"], ["digest", "待消化", "question"], ["mastered", "已掌握", "check"]] as const as [m, l, ic]}
                          <button onclick={() => setMark(m)}>{@html icon(ic, 14)} {l}{currentNote!.mark === m ? " ✓" : ""}</button>
                        {/each}
                        <div class="menu-sep"></div>
                        <button class="danger" onclick={() => setMark(undefined)}>清除标记</button>
                      </div>
                    </details>
                  {/if}

                  {#if sidePanelMode && currentNote}
                    <button
                      class="secondary btn-sm"
                      aria-pressed={noteEditorOpen}
                      onclick={() => (noteEditorOpen = !noteEditorOpen)}
                    >
                      {@html icon("comment", 14)} 批注{openAnnoCount ? ` (${openAnnoCount})` : ""}
                    </button>
                  {/if}

                  {#if headings.length}
                    <details class="menu toc-menu" use:clampMenu>
                      <summary class="secondary btn-sm">{@html icon("toc", 14)} 目录</summary>
                      <div class="menu-panel">
                        {#each headings as heading, index}
                          {@const sm = heading.level === sectionLevel ? currentNote?.sectionMarks?.[heading.text] : undefined}
                          <div class="toc-row">
                            <button
                              title={heading.text}
                              style:padding-left={`${10 + (heading.level - 1) * 12}px`}
                              onclick={() => scrollHeading(index)}
                            >
                              {heading.text}
                            </button>
                            {#if heading.level === sectionLevel && currentNote}
                              <button
                                type="button"
                                class="sec-mark"
                                data-sec={sm || ""}
                                title="标记本节：存疑 / 已懂"
                                onclick={() => toggleSectionMark(heading.text)}
                              >
                                {sm === "ok" ? "✓" : sm === "doubt" ? "?" : "○"}
                              </button>
                            {/if}
                          </div>
                        {/each}
                      </div>
                    </details>
                  {/if}

                  {#if !sidePanelMode && !showRail && (railHasTab.toc || railHasTab.notes || railHasTab.cues)}
                    <button class="secondary btn-sm rail-toggle" onclick={() => (railOpen = true)}>
                      {@html icon("sidebar", 14)} 辅助栏
                    </button>
                  {/if}

                  <div class="seg-tabs" role="group" aria-label="笔记视图模式">
                    <button
                      type="button"
                      class:active={showPreview}
                      onclick={() => {
                        if (!showPreview) {
                          if (noteDirty) void flushNote();
                          showPreview = true;
                        }
                      }}
                    >
                      阅读
                    </button>
                    <button
                      type="button"
                      class:active={!showPreview}
                      onclick={() => {
                        if (showPreview) {
                          showPreview = false;
                          void tick().then(() => noteArea?.focus());
                        }
                      }}
                    >
                      {@html icon("edit", 13)} 编辑
                    </button>
                  </div>

                  <details class="menu" use:clampMenu>
                    <summary class="icon-btn" aria-label="更多笔记操作">{@html icon("more", 15)}</summary>
                    <div class="menu-panel">
                      {#if markdown.trim()}
                        <button onclick={copyMarkdown}>{@html icon("copy", 14)} 复制全文</button>
                        {@render noteExportItems()}
                        <div class="menu-sep"></div>
                      {/if}
                      <button onclick={toggleRevisions}>{showRevisions ? "收起版本历史" : "版本历史"}</button>
                      {#if currentNote}
                        <button onclick={() => renameLibraryNote(currentNote!)}>重命名笔记标题</button>
                      {/if}
                      <div class="menu-sep"></div>
                      <button disabled={busy} onclick={() => queueNote()}>{@html icon("refresh", 14)} 重新生成当前笔记</button>
                      <button disabled={busy} onclick={() => queueNote(true)}>补充画面分析</button>
                      <button disabled={busy} onclick={() => { assistantDraft = { task: "revise", text: "" }; episodeTab = "assistant"; }}>
                        用 AI 修订此笔记
                      </button>
                      {#if currentNote}
                        <div class="menu-sep"></div>
                        <button class="danger" onclick={() => deleteLibraryNote(currentNote!)}>删除当前笔记</button>
                      {/if}
                    </div>
                  </details>
                </div>
              </div>

              {@render customPromptBox()}

              {#if noteJob && isBusy(noteJob.state)}
                <div class="panel" role="status" style="padding:14px 16px">
                  <div class="toolbar" style="justify-content:space-between;margin-bottom:8px">
                    <div class="toolbar">
                      <span class="asr-spinner" aria-hidden="true"></span>
                      <strong>{noteJob.stage || `正在整理${labels[selectedKind]}…`}</strong>
                      {#if noteJob.percent !== undefined}<span class="hint">{noteJob.percent}%</span>{/if}
                    </div>
                    <button class="ghost btn-sm danger" onclick={() => cancelJob(noteJob!)}>取消</button>
                  </div>
                  <div class="asr-track" aria-hidden="true">
                    {#if noteJob.percent === undefined}<span class="is-indeterminate"></span>{:else}<span style:width={`${noteJob.percent}%`}></span>{/if}
                  </div>
                  <span class="hint" style="display:block;margin-top:8px">完成后将自动展示，你可以先切换其他分集或视图。</span>
                </div>
              {:else if noteJob && noteJob.state !== "done"}
                <div class="job" role="status">
                  <span>{noteJob.stage}{noteJob.total ? ` · ${noteJob.completed}/${noteJob.total}` : ""}</span>
                  {#if noteJob.error}<span class="error">{noteJob.error.replace(/^Error:\s*/i, "")}</span>{/if}
                  <div class="actions"><button class="ghost btn-sm" onclick={() => retryJob(noteJob!)}>从断点继续重试</button></div>
                </div>
              {/if}

              {#if noteJob?.output && noteJob.state !== "done"}
                <div class="panel fields">
                  <h2>生成候选</h2>
                  <p class="hint" style="margin:0">笔记在生成期间被手动修改。请检查候选内容再决定是否覆盖。</p>
                  <textarea id="note-candidate" name="note-candidate" class="markdown" readonly value={noteJob.output}></textarea>
                  <div class="actions"><button class="primary btn-sm" onclick={() => applyCandidate(noteJob!)}>应用候选</button></div>
                </div>
              {/if}

              <div class="episode-split" class:with-rail={showRail}>
                <div class="episode-main">
                  {#if (title.trim() || episode.title) !== episode.title && showPreview}
                    <h2 class="note-display-title">{title}</h2>
                  {/if}

                  {#if sidePanelMode && noteEditorOpen && currentNote}
                    <section class="panel">{@render annotationPanel()}</section>
                  {/if}

                  {#if showRevisions}
                    <section class="panel fields">
                      <div class="toolbar" style="justify-content:space-between">
                        <h3>版本历史</h3>
                        <button class="ghost btn-sm" onclick={() => (showRevisions = false)}>收起</button>
                      </div>
                      {#each noteRevisions as rev}
                        <div class="library-row">
                          <span>
                            <strong>{rev.title}</strong>
                            <small>{new Date(rev.createdAt).toLocaleString("zh-CN")} · {rev.markdown.slice(0, 120)}{rev.markdown.length > 120 ? "…" : ""}</small>
                          </span>
                          <button class="secondary btn-sm" onclick={() => restoreRevision(rev)}>恢复</button>
                        </div>
                      {:else}
                        <p class="hint" style="margin:0">还没有可恢复的旧版本。</p>
                      {/each}
                    </section>
                  {/if}

                  {#if showPreview}
                    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                    <article class="preview" bind:this={previewElement} use:enhancePreview onmouseup={captureSelection} onkeyup={captureSelection}>
                      {@html rendered}
                    </article>
                  {:else}
                    <div class="fields">
                      <textarea
                        id="note-markdown"
                        name="note-markdown"
                        class="markdown"
                        bind:this={noteArea}
                        bind:value={markdown}
                        oninput={changed}
                        onpaste={pasteImage}
                        placeholder="在这里编辑 Markdown 笔记；支持直接粘贴截图，修改会自动保存并生成修订记录。"
                      ></textarea>
                      <div class="actions">
                        <span class="spacer">
                          {transcript ? `来源：${sourceLabels[transcript.source]}` : "尚无文字稿"} · {markdown.length.toLocaleString("zh-CN")} 字 · {noteDirty ? "保存中…" : "已自动保存"} · Ctrl/Cmd+S
                        </span>
                        <button type="button" class="secondary btn-sm" onclick={() => insertStamp("note")}>
                          {@html icon("clock", 13)} 插入当前时间
                        </button>
                      </div>
                    </div>
                  {/if}
                </div>

                {#if showRail}
                  <aside class="side-rail panel rail-toc-box" aria-label="学习辅助栏">
                    <div class="toolbar" style="justify-content:space-between;margin-bottom:8px">
                      <div class="seg-tabs" role="tablist" aria-label="辅助面板切换">
                        {#each [["toc", "大纲"], ["notes", "批注"], ["cues", "字幕"]] as const as [t, label]}
                          {#if railHasTab[t]}
                            <button
                              type="button"
                              role="tab"
                              aria-selected={effectiveRailTab === t}
                              class:active={effectiveRailTab === t}
                              onclick={() => (railTab = t)}
                            >
                              {t === "notes" && openAnnoCount ? `${label} (${openAnnoCount})` : label}
                            </button>
                          {/if}
                        {/each}
                      </div>
                      <button class="ghost btn-sm muted" onclick={() => (railOpen = false)}>收起</button>
                    </div>
                    {#if effectiveRailTab === "toc"}
                      {@const marks = Object.values(currentNote?.sectionMarks || {})}
                      <p class="hint" style="margin:0 0 6px;font-size:12px">
                        {marks.length
                          ? `已懂 ${marks.filter((v) => v === "ok").length} · 存疑 ${marks.filter((v) => v === "doubt").length}`
                          : "点击右侧 ○ 标记本节：? 存疑 · ✓ 已懂"}
                      </p>
                      <div class="rail-toc" role="navigation" aria-label="章节大纲">
                        {#each headings as heading, index}
                          {@const sm = heading.level === sectionLevel ? currentNote?.sectionMarks?.[heading.text] : undefined}
                          <div class="toc-row">
                            <button
                              class:active={index === activeHeadingIdx}
                              title={heading.text}
                              style:padding-left={`${8 + (heading.level - 1) * 10}px`}
                              onclick={() => scrollHeading(index)}
                            >
                              {heading.text}
                            </button>
                            {#if heading.level === sectionLevel && currentNote}
                              <button
                                type="button"
                                class="sec-mark"
                                data-sec={sm || ""}
                                title="标记本节：存疑 / 已懂"
                                onclick={() => toggleSectionMark(heading.text)}
                              >
                                {sm === "ok" ? "✓" : sm === "doubt" ? "?" : "○"}
                              </button>
                            {/if}
                          </div>
                        {/each}
                      </div>
                    {:else if effectiveRailTab === "notes" && currentNote}
                      {@render annotationPanel()}
                    {:else if effectiveRailTab === "cues" && transcript}
                      <div class="toolbar" style="margin-bottom:8px">
                        <input
                          id="rail-cue-search"
                          name="rail-cue-search"
                          aria-label="筛选字幕"
                          bind:value={railCueSearch}
                          placeholder="搜索字幕…"
                          style="flex:1;min-height:var(--h-sm)"
                        />
                        <button class="ghost btn-sm" aria-pressed={followVideo} onclick={() => (followVideo = !followVideo)}>跟随</button>
                      </div>
                      <div class="cue-list rail-cues">
                        {#each railCues as { seg, idx } (idx)}
                          <div id={`rail-cue-${idx}`} class="cue-row" class:active-cue={idx === activeCueIdx}>
                            {#if seg.start !== undefined}
                              <button class="cue-time" onclick={() => jumpAt(seg.start!)}>{clock(seg.start)}</button>
                            {/if}
                            <span>{seg.text}</span>
                          </div>
                        {/each}
                      </div>
                    {/if}
                  </aside>
                {/if}
              </div>

              {#if selQuote}
                <div class="sel-pop" style:left={`${selPos.x}px`} style:top={`${selPos.y}px`}>
                  <button
                    type="button"
                    onclick={() => {
                      assistantDraft = { task: "ask", text: `关于笔记中的这段内容：\n> ${selQuote}\n\n请进一步解释或举例说明：` };
                      selQuote = "";
                      episodeTab = "assistant";
                    }}
                  >
                    问助教
                  </button>
                  <button type="button" onclick={createCardFromSelection}>转闪卡</button>
                  <button
                    type="button"
                    onclick={async () => {
                      const q = selQuote;
                      const s = selStart;
                      selQuote = "";
                      await saveToAnnotation(`> ${s !== undefined ? `[${clock(s)}] ` : ""}${q}`);
                    }}
                  >
                    加批注
                  </button>
                </div>
              {/if}
            {/if}

          {:else if episodeTab === "transcript"}
            <input
              id="transcript-file"
              name="transcript-file"
              class="transcript-file"
              type="file"
              accept=".txt,.srt,.vtt,text/plain"
              style="display:none"
              onchange={(e) => {
                void importText(e.currentTarget.files?.[0]);
                e.currentTarget.value = "";
              }}
            />
            <section class="transcript-card">
              <div class="transcript-head">
                <div class="transcript-head-title">
                  <span class="dot" class:done={!!transcript} aria-hidden="true"></span><strong>文字稿</strong>
                  {#if transcript}
                    <span class="hint">{sourceLabels[transcript.source]} · {transcript.segments.length} 条 · {sourceText.length.toLocaleString("zh-CN")} 字</span>
                    {#if resolvedLanguage}<span class="transcript-lang">{resolvedLanguage}</span>{/if}
                  {:else}
                    <span class="hint">暂无文字稿</span>
                  {/if}
                </div>
                <div class="toolbar">
                  {#if subtitleLanguages.length}
                    <select id="subtitle-lang" name="subtitle-lang" aria-label="字幕语言" bind:value={subtitleLanguage} onchange={() => fetchSubtitle(subtitleLanguage)}>
                      {#each subtitleLanguages as item}
                        <option value={item.id}>{item.name}{item.id.startsWith("ai-") ? " · AI" : ""}</option>
                      {/each}
                    </select>
                  {/if}
                  <button
                    class={transcript ? "secondary btn-sm" : "primary btn-sm"}
                    disabled={busy || isBusy(asrJob?.state)}
                    onclick={startAsr}
                  >
                    {transcript ? "重新转写" : "提取音轨并转写"}
                  </button>
                  <details class="menu" use:clampMenu>
                    <summary class="secondary btn-sm">更多 {@html icon("chevron", 13)}</summary>
                    <div class="menu-panel">
                      <button disabled={busy} onclick={() => fetchSubtitle()}>重新读取平台字幕</button>
                      <button onclick={() => document.querySelector<HTMLInputElement>("#transcript-file")?.click()}>导入替换 (.txt/.srt/.vtt)</button>
                      {#if transcript}
                        <div class="menu-sep"></div>
                        <button disabled={!sourceText} onclick={() => download(`${episode!.bvid}-p${episode!.page}.txt`, sourceText, "text/plain;charset=utf-8")}>
                          导出纯文本 (.txt)
                        </button>
                        <button disabled={draftDirty || bulkEstimated || reviewCount > 0} onclick={() => exportCues("srt")}>
                          导出字幕 (.srt)
                        </button>
                        <button disabled={draftDirty || bulkEstimated || reviewCount > 0} onclick={() => exportCues("vtt")}>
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
                  onStop={cancelJob}
                  onRetry={retryJob}
                  onDismiss={() => {
                    asrDismissed = `${asrJob!.id}:${asrJob!.updatedAt}`;
                    try { localStorage.setItem("keji-note:asr-dismissed", asrDismissed); } catch {}
                  }}
                />
              {/if}

              {#if !transcript && !editorOpen}
                <div class="transcript-empty">
                  <strong>当前小节暂无字幕或文字稿</strong>
                  <span class="hint">无需播放视频，可在后台自动提取音轨并转写，或手动粘贴／导入已有文字稿。</span>
                  <div class="toolbar">
                    <button class="primary" disabled={busy || isBusy(asrJob?.state)} onclick={startAsr}>提取音轨并转写</button>
                    <button class="secondary" disabled={busy} onclick={toggleEditor}>手动粘贴</button>
                    <button class="secondary" disabled={busy} onclick={() => document.querySelector<HTMLInputElement>("#transcript-file")?.click()}>导入文件</button>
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
                  <span class="spacer">{reviewCount ? `有 ${reviewCount} 条异常时间轴待校对。` : "每段包含时间轴，修改后点击确认保存。"}</span>
                  <button class="secondary btn-sm" disabled={busy} onclick={replayCueText}>回听光标所在字幕</button>
                  <button class="secondary btn-sm" type="button" onclick={toggleEditor}>收起</button>
                  <button class="primary btn-sm" disabled={busy || (!draftDirty && !reviewCount && !bulkEstimated)} onclick={saveCueDraft}>
                    确认校对并保存
                  </button>
                </div>
              {:else}
                {#if bulkEstimated}
                  <div class="asr-outcome" data-outcome="cancelled">
                    <span>当前时间轴为分段估算，仅看笔记可忽略；导出 SRT/VTT 前请确认。</span>
                    <button class="secondary btn-sm" disabled={busy} onclick={confirmAllEstimated}>全部确认无误</button>
                  </div>
                {/if}
                <div class="cue-toolbar">
                  <input id="cue-search" name="cue-search" aria-label="搜索文字稿" bind:value={cueSearch} placeholder="搜索文字稿关键词…" />
                  <button class="secondary btn-sm" aria-pressed={followVideo} onclick={() => (followVideo = !followVideo)}>跟随播放</button>
                  {#if reviewCount}
                    <button class="secondary btn-sm" aria-pressed={cueReviewOnly} onclick={() => (cueReviewOnly = !cueReviewOnly)}>仅看异常 ({reviewCount})</button>
                  {/if}
                  <button class="secondary btn-sm" onclick={toggleEditor}>展开 SRT 校对</button>
                </div>
                <div class="cue-list">
                  {#each visibleCues as { seg, idx } (idx)}
                    {@const showRowWarn = seg.review && (!bulkEstimated || !seg.review.includes("估算"))}
                    <div id={`cue-${idx}`} class="cue-row" class:active-cue={idx === activeCueIdx}>
                      {#if seg.start !== undefined}
                        <button class="cue-time" title="点击跳转到视频该时间点" onclick={() => jumpAt(seg.start!)}>{clock(seg.start)}</button>
                      {/if}
                      <div class="cue-body">
                        {#if editingCueIndex === idx}
                          <input
                            id="cue-edit-inline"
                            name="cue-edit-inline"
                            use:focusOnMount
                            aria-label="编辑该句文字"
                            bind:value={editingCueValue}
                            onblur={() => commitCueEdit(idx)}
                            onkeydown={(e) => {
                              if (e.key === "Enter") commitCueEdit(idx);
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
                            <button class="ghost btn-sm" style="min-height:20px;padding:0 4px;font-size:11.5px" onclick={() => commitCueEdit(idx, true)}>
                              确认无误
                            </button>
                          </span>
                        {/if}
                      </div>
                      <div class="cue-ops">
                        <button
                          class="ghost btn-sm muted"
                          title="向助教追问该句"
                          onclick={() => {
                            assistantDraft = {
                              task: "ask",
                              text: `${seg.start !== undefined ? `[${clock(seg.start)}] ` : ""}「${seg.text}」这里请深入解释：`,
                            };
                            episodeTab = "assistant";
                          }}
                        >
                          问助教
                        </button>
                        <button
                          class="ghost btn-sm muted"
                          title="将该句转为闪卡"
                          onclick={() => draftCardModal(`请解释：${seg.text.slice(0, 60)}`, seg.text, seg.start)}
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
                  <span>{draftDirty ? "正在保存修改…" : "点击左侧时间跳播；点击文字校对；悬停右侧可快捷问助教或制卡。"}</span>
                </div>
              {/if}
            </section>

          {:else if episodeTab === "assistant"}
            {#key episode.id}
              <Assistant
                bind:task={assistantTask}
                bind:draft={assistantDraft}
                note={currentNote}
                noteKindLabel={labels[selectedKind]}
                headings={headings.map((h) => h.text)}
                {siblingNotes}
                {transcript}
                {episode}
                modelMode={settings.model.mode}
                {renderMarkdown}
                onNotify={(t) => (message = t)}
                onTimeLink={enhancePreview}
                onSyncTime={syncBilibiliTime}
                onSaveAnnotation={saveToAnnotation}
                onDraftCard={draftCardModal}
              />
            {/key}
          {/if}
        </div>
      {/if}

      {#if episode || view === "due-cards"}
        <div class={view === "due-cards" ? "page-wrap" : "episode-wrap"} hidden={!showStudy}>
          <Study
            active={showStudy}
            episodeId={view === "due-cards" ? "" : episode?.id || ""}
            kind={view === "due-cards" ? "cards" : episodeTab === "quiz" ? "quiz" : "cards"}
            quizzes={allQuizzes}
            cards={allCards}
            {jobs}
            episodes={allEpisodes}
            {hasModel}
            hasTranscript={!!transcript}
            hasNote={!!currentNote && isNoteComplete(currentNote)}
            studySettings={settings.study}
            {renderMarkdown}
            onTimeLink={enhancePreview}
            onJump={jumpAt}
            downloadFile={download}
            onNotify={(t) => (message = t)}
            onRetry={retryJob}
            onConfirmAction={confirmAction}
            onBadge={notifyBadge}
            onDraftCard={draftCardModal}
            onAskAssistant={(prompt) => {
              assistantDraft = { task: "ask", text: prompt, auto: true };
              episodeTab = "assistant";
            }}
            onGoTranscript={() => (episodeTab = "transcript")}
            onGoSettings={() => navigate("settings")}
            onGoCards={() => (episodeTab = "cards")}
            onConfirmCardsMode={confirmCardsMode}
            bind:allDue={allDueMode}
          />
        </div>
      {/if}

      {#if view === "library"}
        <Library
          {allNotes}
          {allQuizzes}
          {allCards}
          {allReviews}
          {allEpisodes}
          {transcriptEpIds}
          {settings}
          {busy}
          {syncConflicts}
          {recoveryPoints}
          {mediaStats}
          mediaAssetCount={mediaAssets.length}
          {labels}
          {markLabels}
          {formatBytes}
          {clampMenu}
          downloadFile={download}
          onOpenEpisode={(ep, kind, tab) => void openEpisodeTarget(ep, kind, tab || "notes", true)}
          onOpenDueCards={openDueCards}
          onGoSettingsStorage={() => {
            settingsGroup = "storage";
            void navigate("settings");
          }}
          onSyncNow={syncNow}
          onExportBackup={exportBackup}
          onImportBackup={importBackup}
          onRestoreLatestRevision={restoreLatestRevision}
          onRestoreSnapshot={restoreSnapshot}
          onExportNoteZip={(note) => void run(async () => download(`${note.title}.zip`, await noteZip(note), "application/zip"))}
          onClearMediaCache={clearMediaCache}
          onRenameEpisodeNote={(note) => void renameLibraryNote(note)}
          onDeleteEpisodeNotes={(ep, epNotes) => void deleteEpisodeNotes(ep, epNotes)}
          onNotify={(t) => (message = t)}
        />

      {:else if view === "settings"}
        <div class="settings-layout">
          <nav class="settings-nav" aria-label="设置分组">
            {#each [["model", "01 模型与生成"], ["asr", "02 语音转写"], ["storage", "03 同步与备份"], ["study", "04 外观与学习"]] as const as [id, label]}
              <button class="nav-btn" class:active={settingsGroup === id} onclick={() => { message = ""; settingsGroup = id; }}>
                {label}
              </button>
            {/each}
            <p class="hint" style="padding:0 12px">切换分组不会丢失未保存的修改。</p>
          </nav>

          <div class="settings-section">
            {#if settingsGroup === "model"}
              <div>
                <h2>模型与生成</h2>
                <p class="hint">配置 OpenAI 兼容模型接口、模型能力和分段生成参数。</p>
              </div>
              <div class="panel fields">
                {@render presetBar(modelPresets, "model")}
                <label for="model-url">
                  API 地址
                  <input id="model-url" name="model-url" type="url" placeholder="https://…/v1/chat/completions" bind:value={settings.model.url} />
                  <small class="hint">可填写 /v1 基础地址，请求时自动补全 /chat/completions。</small>
                </label>
                <label for="model-name">
                  模型名称
                  <input id="model-name" name="model-name" bind:value={settings.model.model} />
                  <small class="hint">实际发送给 API 的模型 ID。</small>
                </label>
                <label for="model-mode">
                  模型能力
                  <select id="model-mode" name="model-mode" bind:value={settings.model.mode}>
                    {#each [
                      ["text", "仅文本（只读文字稿）"],
                      ["image", "图文多模态（文字稿 + 关键帧截图）"],
                      ["video", "视频画面（文字稿 + 视频画面，不含音轨）"],
                      ["omni", "音视频全模态（免字幕直接理解画面与声音）"],
                    ] as [v, l]}
                      <option value={v}>{l}</option>
                    {/each}
                  </select>
                </label>
                <label for="model-key">
                  API Key
                  <div class="key-field">
                    <input id="model-key" name="model-key" type={reveal.model ? "text" : "password"} bind:value={settings.model.key} />
                    <button type="button" class="icon-btn" aria-label="显示或隐藏 API Key" onclick={() => (reveal.model = !reveal.model)}>
                      {@html icon("eye", 14)}
                    </button>
                  </div>
                  <small class="hint">仅保存在本机浏览器中，只在请求时发送给你配置的 API 服务。</small>
                </label>
                <label for="model-parallel">
                  笔记分段并行数
                  <select id="model-parallel" name="model-parallel" bind:value={settings.model.parallel}>
                    {#each [[1, "1 段（顺序处理）"], [2, "2 段（推荐）"], [3, "3 段"], [4, "4 段"]] as [v, l]}
                      <option value={v}>{l}</option>
                    {/each}
                  </select>
                  <small class="hint">长文字稿按可用上下文动态分段并行处理（最多 4 段），然后整合汇总。</small>
                </label>
                <details class="nested-details">
                  <summary style="cursor:pointer;font-weight:500">高级生成偏好</summary>
                  <div class="fields" style="margin-top:12px">
                    <label for="model-prompt">
                      全局附加提示词（适用于所有笔记形式）
                      <textarea id="model-prompt" name="model-prompt" rows="3" bind:value={settings.model.prompt} placeholder="留空则不追加；填写后将作为额外要求附在所有类型的笔记生成中"></textarea>
                    </label>
                    <label for="model-ctx">
                      模型上下文 token 数
                      <input id="model-ctx" name="model-ctx" type="number" min="4096" step="1024" bind:value={settings.model.contextTokens} />
                    </label>
                    <label for="model-temp">
                      生成随机度（Temperature）
                      <input id="model-temp" name="model-temp" type="number" min="0" max="2" step="0.1" bind:value={settings.model.temperature} />
                      <small class="hint">控制输出发散程度（0–2），推荐 0.2–0.4。</small>
                    </label>
                  </div>
                </details>
                <div class="actions"><button class="secondary btn-sm" disabled={busy} onclick={testModel}>测试模型连接</button></div>
              </div>

            {:else if settingsGroup === "asr"}
              <div>
                <h2>语音转写</h2>
                <p class="hint">没有字幕时可提取音轨通过 VAD 分段转写，支持 Whisper、音频 Chat 与 Ollama 原生 ASR。</p>
              </div>
              <div class="panel fields">
                {@render presetBar(asrPresets, "asr")}
                <label for="asr-url">
                  转写服务地址
                  <input id="asr-url" name="asr-url" type="url" placeholder="https://…/v1/audio/transcriptions" bind:value={settings.asr.url} />
                  <small class="hint">支持 /v1/audio/transcriptions、音频 /v1/chat/completions 和 Ollama /api/chat。</small>
                </label>
                <label for="asr-model">
                  识别模型
                  <input id="asr-model" name="asr-model" bind:value={settings.asr.model} />
                  <small class="hint">例如 whisper-1 或 qwen3-asr。</small>
                </label>
                <label for="asr-glossary">
                  专业词汇（{settings.asr.glossary.length}/200）
                  <textarea id="asr-glossary" name="asr-glossary" rows="3" maxlength="200" bind:value={settings.asr.glossary}></textarea>
                  <small class="hint">用英文逗号分隔课程专有名词或缩写，帮助模型更准确识别。</small>
                </label>
                <label for="asr-key">
                  API Key
                  <div class="key-field">
                    <input id="asr-key" name="asr-key" type={reveal.asr ? "text" : "password"} bind:value={settings.asr.key} />
                    <button type="button" class="icon-btn" aria-label="显示或隐藏 API Key" onclick={() => (reveal.asr = !reveal.asr)}>
                      {@html icon("eye", 14)}
                    </button>
                  </div>
                  <small class="hint">可选；仅发送给你配置的转写服务。</small>
                </label>
                <div class="actions"><button class="secondary btn-sm" disabled={busy} onclick={testAsr}>测试 ASR 音频请求</button></div>
              </div>

            {:else if settingsGroup === "storage"}
              <div>
                <h2>同步与备份</h2>
                <p class="hint">管理本机完整备份、WebDAV 云同步与媒体缓存。</p>
              </div>
              <div class="panel fields">
                <h3>本机完整备份</h3>
                <p class="hint" style="margin:0">导出包含笔记、闪卡、自测、对话与批注的 JSON；导入时按更新时间合并较新记录，并在导入前保存恢复点。</p>
                <div class="toolbar">
                  <button class="secondary btn-sm" disabled={busy} onclick={exportBackup}>导出备份 (.json)</button>
                  <label class="file btn-sm">
                    导入备份
                    <input id="settings-import" name="settings-import" type="file" accept=".json,application/json" onchange={(e) => void importBackup(e.currentTarget.files?.[0])} />
                  </label>
                </div>
              </div>
              <div class="panel fields">
                <h3>WebDAV 同步</h3>
                <label for="webdav-url">WebDAV 备份地址（可选）<input id="webdav-url" name="webdav-url" type="url" bind:value={settings.webdav.url} /></label>
                <label for="webdav-user">WebDAV 用户名（可选）<input id="webdav-user" name="webdav-user" bind:value={settings.webdav.username} /></label>
                <label for="webdav-pass">
                  WebDAV 密码或应用专用密码（可选）
                  <div class="key-field">
                    <input id="webdav-pass" name="webdav-pass" type={reveal.webdav ? "text" : "password"} bind:value={settings.webdav.password} />
                    <button type="button" class="icon-btn" aria-label="显示或隐藏密码" onclick={() => (reveal.webdav = !reveal.webdav)}>
                      {@html icon("eye", 14)}
                    </button>
                  </div>
                </label>
                <label class="check" for="webdav-auto"><input id="webdav-auto" name="webdav-auto" type="checkbox" bind:checked={settings.webdav.auto} />变更后自动同步</label>
                <div class="actions"><button class="secondary btn-sm" disabled={busy} onclick={testWebdav}>测试 WebDAV 连接</button></div>
              </div>
              <div class="panel fields">
                <h3>媒体缓存</h3>
                <strong>总计 {formatBytes(mediaStats.total)}</strong>
                <div class="toolbar hint">
                  <span>采样画面 {formatBytes(mediaStats.video)}</span>
                  <span>视频片段 {formatBytes(mediaStats.clip)}</span>
                  <span>音画合成 {formatBytes(mediaStats.combined)}</span>
                  <span>音轨 {formatBytes(mediaStats.audio)}</span>
                </div>
                <p class="hint" style="margin:0">已缓存 {mediaEpisodeCount} 个分集；不会影响文字稿、笔记与图片。</p>
                <div class="actions">
                  <button class="secondary btn-sm" disabled={busy || !mediaAssets.length} onclick={clearMediaCache}>清理全部媒体缓存</button>
                </div>
              </div>
              <details class="panel" style="margin:0">
                <summary style="cursor:pointer;font-weight:500">已授权域名与隐私</summary>
                <p class="hint" style="margin:8px 0 0">笔记和设置保存在本机；只有已授权的模型、ASR 与 WebDAV 服务会收到对应请求。</p>
                <div class="origin-list">
                  {#each authorizedOrigins as origin}
                    <code class="origin-chip">{origin}</code>
                  {:else}
                    <small class="hint">暂未授权第三方服务域名；保存或测试配置时将请求对应权限。</small>
                  {/each}
                </div>
              </details>

            {:else}
              <div>
                <h2>外观与学习</h2>
                <p class="hint">自定义明暗主题、FSRS 间隔重复记忆参数与键盘快捷键。</p>
              </div>
              <div class="panel fields">
                <label for="theme-select">
                  界面主题（切换立即生效）
                  <select id="theme-select" name="theme-select" value={theme} onchange={(e) => applyTheme(e.currentTarget.value as Theme)}>
                    {#each [["auto", "跟随系统"], ["light", "浅色模式"], ["dark", "深色模式"]] as [v, l]}
                      <option value={v}>{l}</option>
                    {/each}
                  </select>
                </label>
              </div>
              <div class="panel fields">
                <h3>FSRS 记忆闪卡偏好</h3>
                <label for="study-retention">
                  目标记忆保持率
                  <select id="study-retention" name="study-retention" bind:value={settings.study.retention}>
                    {#each [[0.85, "85%（轻松，复习间隔较长）"], [0.9, "90%（均衡推荐）"], [0.95, "95%（考前强化，复习更密）"]] as [v, l]}
                      <option value={v}>{l}</option>
                    {/each}
                  </select>
                </label>
                <label for="study-limit">
                  每日旧卡复习上限
                  <select id="study-limit" name="study-limit" bind:value={settings.study.dailyLimit}>
                    {#each [20, 50, 100, 200] as n}<option value={n}>{n} 张{n === 50 ? "（推荐）" : ""}</option>{/each}
                  </select>
                </label>
                <label for="study-new-limit">
                  每日新卡学习上限
                  <select id="study-new-limit" name="study-new-limit" bind:value={settings.study.newLimit}>
                    {#each [10, 20, 30, 50] as n}<option value={n}>{n} 张{n === 20 ? "（推荐）" : ""}</option>{/each}
                  </select>
                </label>
                <label class="check" for="study-recall">
                  <input id="study-recall" name="study-recall" type="checkbox" bind:checked={settings.study.activeRecall} />默认先写回忆要点再翻面
                </label>
              </div>
              <div class="panel fields">
                <h3>键盘快捷键</h3>
                <p class="hint" style="margin:0">工作区：<code>Alt+Shift+K</code> · 保存笔记：<code>Ctrl/Cmd+S</code> · 发送助教：<code>Ctrl/Cmd+Enter</code></p>
                <p class="hint" style="margin:0">复习闪卡：<code>Space</code> 翻面 · <code>1–4</code> 评分 · <code>Ctrl/Cmd+Z</code> 撤销上一步</p>
                <div>
                  <button class="ghost btn-sm" type="button" onclick={() => void browser.tabs.create({ url: "chrome://extensions/shortcuts" })}>
                    更改浏览器全局快捷键 {@html icon("external", 13)}
                  </button>
                </div>
              </div>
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

{#if scrollY > 600}
  <button class="back-top secondary btn-sm" aria-label="回到顶部" onclick={() => window.scrollTo({ top: 0, behavior: "smooth" })}>{@html icon("up", 14)} 顶部</button>
{/if}
