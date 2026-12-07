<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
  import { markdown as markdownLang } from "@codemirror/lang-markdown";
  import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
  import { search, searchKeymap } from "@codemirror/search";
  import { EditorState } from "@codemirror/state";
  import {
    drawSelection,
    EditorView,
    highlightActiveLine,
    highlightActiveLineGutter,
    keymap,
    lineNumbers,
    placeholder as placeholderExt,
  } from "@codemirror/view";
  import { tags } from "@lezer/highlight";

  export let value = "";
  export let placeholder = "";
  export let onChange: (next: string) => void = () => {};
  export let onPasteImage: (event: ClipboardEvent) => void = () => {};
  export let onSave: () => void = () => {};

  let host: HTMLDivElement;
  let view: EditorView | undefined;
  let internalSync = false;

  const mdHighlight = HighlightStyle.define([
    { tag: tags.heading1, fontSize: "1.24em", fontWeight: "700", color: "var(--accent)" },
    { tag: tags.heading2, fontSize: "1.12em", fontWeight: "700", color: "var(--accent)" },
    { tag: [tags.heading3, tags.heading4], fontWeight: "600", color: "var(--text)" },
    { tag: tags.strong, fontWeight: "700" },
    { tag: tags.emphasis, fontStyle: "italic" },
    { tag: tags.strikethrough, textDecoration: "line-through", color: "var(--text-muted)" },
    {
      tag: tags.monospace,
      fontFamily: 'ui-monospace, "JetBrains Mono", monospace',
      backgroundColor: "var(--code-bg)",
      color: "var(--accent)",
      borderRadius: "3px",
      padding: "0 2px",
    },
    { tag: [tags.link, tags.url], color: "var(--accent)", textDecoration: "underline" },
    { tag: tags.quote, color: "var(--text-muted)", fontStyle: "italic" },
    { tag: [tags.meta, tags.processingInstruction, tags.punctuation], color: "var(--text-muted)" },
    { tag: [tags.keyword, tags.operator], color: "var(--warn)" },
    { tag: [tags.string, tags.number], color: "var(--success)" },
    { tag: tags.comment, color: "var(--text-muted)", fontStyle: "italic" },
  ]);

  const editorTheme = EditorView.theme({
    "&": {
      height: "100%",
      fontSize: "14px",
      backgroundColor: "var(--surface)",
      color: "var(--text)",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: 'ui-monospace, "JetBrains Mono", monospace',
      lineHeight: "1.7",
    },
    ".cm-content": { padding: "14px 18px", caretColor: "var(--accent)" },
    ".cm-gutters": {
      backgroundColor: "var(--surface-2)",
      color: "var(--text-muted)",
      borderRight: "1px solid var(--border)",
      userSelect: "none",
    },
    ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)" },
    ".cm-activeLineGutter": {
      backgroundColor: "color-mix(in srgb, var(--accent) 12%, transparent)",
      color: "var(--text)",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "color-mix(in srgb, var(--accent) 22%, transparent)",
    },
    "&.cm-focused": { outline: "none" },
  });

  export function focus() {
    view?.focus();
  }

  export function insertText(text: string) {
    if (!view) return;
    const { from, to } = view.state.selection.main;
    const pos = from + text.length;
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: pos } });
    view.focus();
  }

  export function jumpToOffset(from: number, to = from) {
    if (!view) return;
    const max = view.state.doc.length;
    const a = Math.max(0, Math.min(from, max));
    const b = Math.max(a, Math.min(to, max));
    view.dispatch({
      selection: { anchor: a, head: b },
      effects: EditorView.scrollIntoView(a, { y: "start", yMargin: 48 }),
    });
    view.focus();
  }

  onMount(() => {
    view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          drawSelection(),
          history(),
          search(),
          markdownLang(),
          syntaxHighlighting(mdHighlight),
          editorTheme,
          EditorView.lineWrapping,
          placeholderExt(placeholder),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                onSave();
                return true;
              },
            },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          EditorView.domEventHandlers({
            paste: (e) => {
              onPasteImage(e);
            },
          }),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            internalSync = true;
            onChange(u.state.doc.toString());
            internalSync = false;
          }),
        ],
      }),
      parent: host,
    });
  });

  $: if (view && !internalSync && value !== view.state.doc.toString()) {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }

  onDestroy(() => view?.destroy());
</script>

<div class="md-editor" bind:this={host}></div>
