<script lang="ts">
  import { icon } from "./icons";
  import { layoutMarginCards } from "../lib/annotations";
  import { clock } from "../lib/subtitles";
  import type { NoteAnnotation } from "../lib/types";

  type DraftAnchor = {
    quote?: string;
    prefix?: string;
    suffix?: string;
    time?: number;
    anchorTop?: number;
  };

  export let items: NoteAnnotation[] = [];
  export let draft: DraftAnchor | null = null;
  export let matchedIds: Set<string> = new Set();
  export let anchorTops: Record<string, number> = {};
  export let activeId = "";
  export let hoverId = "";
  export let filter: "open" | "all" = "open";
  export let floating = false;
  export let trackEl: HTMLElement | undefined = undefined;
  export let onCreate: (draft: DraftAnchor, text: string) => void = () => {};
  export let onCancelDraft: () => void = () => {};
  export let onReply: (id: string, text: string) => void = () => {};
  export let onToggleResolve: (id: string) => void = () => {};
  export let onDelete: (id: string, commentId?: string) => void = () => {};
  export let onSelect: (id: string) => void = () => {};
  export let onHover: (id: string) => void = () => {};
  export let onJumpTime: (sec: number) => void = () => {};
  export let onStartGeneral: () => void = () => {};

  let draftText = "";
  let replyText = "";
  let heights: Record<string, number> = {};
  let lastDraft: DraftAnchor | null = null;
  let lastActive = "";

  $: if (draft !== lastDraft) {
    lastDraft = draft;
    draftText = "";
  }
  $: if (activeId !== lastActive) {
    lastActive = activeId;
    replyText = "";
  }
  $: openCount = items.filter((a) => !a.resolved).length;
  $: visibleItems = filter === "all" ? items : items.filter((a) => !a.resolved);
  $: layoutItems = [
    ...(draft
      ? [
          {
            id: "__draft__",
            anchorTop: anchorTops.__draft__ ?? draft.anchorTop,
            height: heights.__draft__ || 136,
          },
        ]
      : []),
    ...visibleItems.map((a) => ({
      id: a.id,
      anchorTop: !a.resolved && a.quote && matchedIds.has(a.id) ? anchorTops[a.id] : undefined,
      height: heights[a.id] || 92,
    })),
  ];
  $: cardTops = floating ? layoutMarginCards(layoutItems) : {};
  $: trackHeight = floating
    ? Math.max(0, ...layoutItems.map((i) => (cardTops[i.id] ?? 0) + i.height))
    : 0;

  const autoFocus = (node: HTMLElement) => {
    node.focus();
    return {};
  };
  const fmtTime = (ms: number) =>
    ms ? new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "";

  function measure(node: HTMLElement, id: string) {
    const update = () => {
      const h = node.offsetHeight;
      if (h && heights[id] !== h) heights = { ...heights, [id]: h };
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(node);
    return { destroy: () => ro.disconnect() };
  }

  function submitDraft() {
    if (!draft || !draftText.trim()) return;
    onCreate(draft, draftText.trim());
    draftText = "";
  }

  function submitReply(id: string) {
    if (!replyText.trim()) return;
    onReply(id, replyText.trim());
    replyText = "";
  }
</script>

<div class="feishu-head">
  <div class="seg-tabs" role="group" aria-label="批注筛选">
    <button type="button" class:active={filter === "open"} onclick={() => (filter = "open")}>
      未解决 ({openCount})
    </button>
    <button type="button" class:active={filter === "all"} onclick={() => (filter = "all")}>
      全部 ({items.length})
    </button>
  </div>
  <button type="button" class="ghost btn-sm" onclick={onStartGeneral}>+ 全文批注</button>
</div>

<div
  class="feishu-track"
  class:is-floating={floating}
  style:min-height={floating && trackHeight ? `${trackHeight}px` : undefined}
  bind:this={trackEl}
>
  {#if draft}
    <form
      class="anno-card is-draft is-active"
      style:top={floating ? `${cardTops.__draft__ ?? 0}px` : undefined}
      use:measure={"__draft__"}
      onsubmit={(e) => {
        e.preventDefault();
        submitDraft();
      }}
    >
      <div class="anno-card-head">
        <span class="hint">{draft.quote ? "划线批注" : "全文批注"}</span>
        {#if draft.time !== undefined}
          <button type="button" class="cue-time" onclick={() => onJumpTime(draft!.time!)}>
            {clock(draft.time)}
          </button>
        {/if}
      </div>
      {#if draft.quote}<blockquote class="anno-quote">{draft.quote}</blockquote>{/if}
      <textarea
        id="anno-draft-text"
        name="anno-draft-text"
        rows="3"
        use:autoFocus
        bind:value={draftText}
        placeholder="输入批注内容，Ctrl/Cmd + Enter 提交…"
        onkeydown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            submitDraft();
          }
        }}></textarea>
      <div class="actions">
        <button type="button" class="secondary btn-sm" onclick={onCancelDraft}>取消</button>
        <button class="primary btn-sm" disabled={!draftText.trim()}>提交</button>
      </div>
    </form>
  {/if}

  {#each visibleItems as anno (anno.id)}
    {@const detached = Boolean(anno.quote && !anno.resolved && !matchedIds.has(anno.id))}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions a11y_click_events_have_key_events -->
    <article
      class="anno-card"
      data-anno-card={anno.id}
      class:is-active={activeId === anno.id}
      class:is-hover={hoverId === anno.id}
      class:is-resolved={anno.resolved}
      style:top={floating ? `${cardTops[anno.id] ?? 0}px` : undefined}
      use:measure={anno.id}
      onclick={() => onSelect(anno.id)}
      onmouseenter={() => onHover(anno.id)}
      onmouseleave={() => onHover("")}
    >
      <div class="anno-card-head">
        {#if anno.time !== undefined}
          <button
            type="button"
            class="cue-time"
            onclick={(e) => {
              e.stopPropagation();
              onJumpTime(anno.time!);
            }}
          >
            {clock(anno.time)}
          </button>
        {/if}
        {#if detached}<span class="anno-detached">原文已变更</span>{/if}
        {#if anno.resolved}<span class="hint">已解决</span>{/if}
        <span class="spacer"></span>
        <button
          type="button"
          class="icon-btn"
          title={anno.resolved ? "重新打开" : "标记已解决"}
          aria-label={anno.resolved ? "重新打开" : "标记已解决"}
          onclick={(e) => {
            e.stopPropagation();
            onToggleResolve(anno.id);
          }}
        >
          {@html icon("check", 13)}
        </button>
        <button
          type="button"
          class="icon-btn"
          title="删除批注"
          aria-label="删除批注"
          onclick={(e) => {
            e.stopPropagation();
            onDelete(anno.id);
          }}
        >
          ×
        </button>
      </div>
      {#if anno.quote}<blockquote class="anno-quote">{anno.quote}</blockquote>{/if}
      <div class="anno-thread">
        {#each anno.comments as c (c.id)}
          <div class="anno-comment">
            <p>{c.text}</p>
            <div class="anno-comment-meta">
              {#if c.createdAt}<span class="hint">{fmtTime(c.createdAt)}</span>{/if}
              {#if anno.comments.length > 1}
                <button
                  type="button"
                  class="ghost btn-sm"
                  aria-label="删除此条回复"
                  onclick={(e) => {
                    e.stopPropagation();
                    onDelete(anno.id, c.id);
                  }}
                >
                  删除
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
      {#if activeId === anno.id && !anno.resolved}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <form
          class="anno-reply-form"
          onclick={(e) => e.stopPropagation()}
          onsubmit={(e) => {
            e.preventDefault();
            submitReply(anno.id);
          }}
        >
          <input
            id={`anno-reply-${anno.id}`}
            name="anno-reply-text"
            aria-label="追记或回复"
            bind:value={replyText}
            placeholder="追记或回复…"
          />
          <button class="secondary btn-sm" disabled={!replyText.trim()}>发送</button>
        </form>
      {/if}
    </article>
  {:else}
    {#if !draft}<p class="hint" style="margin:6px 0">
        {items.length
          ? "当前筛选下暂无批注。"
          : "在正文中划词即可发起批注，或点击右上角“+ 全文批注”。"}
      </p>{/if}
  {/each}
</div>
