import { parseAnnotations } from "./markdown";
import type { Note, NoteAnnotation } from "./types";

type TextSlice = { node: Text; start: number; end: number };
type MarginItem = { id: string; anchorTop?: number; height: number };

const SKIP_SEL = ".katex, .code-copy, button, script, style";

export function readNoteAnnos(note?: Pick<Note, "note" | "annotations">): NoteAnnotation[] {
  if (note?.annotations) return note.annotations;
  return parseAnnotations(note?.note || "").map((item, idx) => ({
    id: `legacy-${idx}`,
    resolved: item.done,
    ...(item.time !== undefined ? { time: item.time } : {}),
    createdAt: 0,
    comments: [{ id: `legacy-c-${idx}`, text: item.text, createdAt: 0 }],
  }));
}

export const openAnnoCount = (note?: Pick<Note, "note" | "annotations">) =>
  readNoteAnnos(note).filter((a) => !a.resolved).length;

function collectText(root: HTMLElement): { nodes: TextSlice[]; fullText: string } {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: TextSlice[] = [];
  let fullText = "";
  for (let cur = walker.nextNode() as Text | null; cur; cur = walker.nextNode() as Text | null) {
    if (cur.parentElement?.closest(SKIP_SEL)) continue;
    const len = cur.data.length;
    if (!len) continue;
    nodes.push({ node: cur, start: fullText.length, end: fullText.length + len });
    fullText += cur.data;
  }
  return { nodes, fullText };
}

function resolvePoint(nodes: TextSlice[], container: Node, offset: number): number | null {
  const direct = nodes.find((n) => n.node === container);
  if (direct) return direct.start + Math.min(offset, direct.node.data.length);
  const r = document.createRange();
  r.setStart(container, offset);
  r.collapse(true);
  for (const slice of nodes) {
    const pos = slice.node.compareDocumentPosition(r.startContainer);
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return slice.start;
  }
  return nodes.length ? nodes[nodes.length - 1]!.end : null;
}

export function captureAnchor(
  root: HTMLElement,
  range: Range,
): { quote: string; prefix: string; suffix: string } | null {
  const rawSel = range.toString().trim();
  if (rawSel.length < 2 || rawSel.length > 600) return null;
  const elA =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const elB =
    range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
  if (elA?.closest(SKIP_SEL) || elB?.closest(SKIP_SEL))
    return { quote: rawSel, prefix: "", suffix: "" };
  const { nodes, fullText } = collectText(root);
  const a = resolvePoint(nodes, range.startContainer, range.startOffset);
  const b = resolvePoint(nodes, range.endContainer, range.endOffset);
  if (a === null || b === null || b <= a) return { quote: rawSel, prefix: "", suffix: "" };
  const raw = fullText.slice(a, b);
  const lead = raw.length - raw.trimStart().length;
  const tail = raw.length - raw.trimEnd().length;
  const s = a + lead;
  const e = Math.max(s, b - tail);
  const quote = fullText.slice(s, e);
  if (quote.length < 2) return { quote: rawSel, prefix: "", suffix: "" };
  return {
    quote,
    prefix: fullText.slice(Math.max(0, s - 32), s),
    suffix: fullText.slice(e, e + 32),
  };
}

export function locateAnchor(
  fullText: string,
  anchor: Pick<NoteAnnotation, "quote" | "prefix" | "suffix">,
): [number, number] | null {
  const quote = anchor.quote;
  if (!quote) return null;
  const hits: number[] = [];
  for (let i = fullText.indexOf(quote); i >= 0; i = fullText.indexOf(quote, i + 1)) hits.push(i);
  if (!hits.length) return null;
  if (hits.length === 1) return [hits[0]!, hits[0]! + quote.length];
  const pre = anchor.prefix || "";
  const suf = anchor.suffix || "";
  let best = hits[0]!;
  let bestScore = -1;
  for (const idx of hits) {
    let score = 0;
    for (let k = 1; k <= pre.length && idx - k >= 0; k++) {
      if (pre[pre.length - k] === fullText[idx - k]) score++;
      else break;
    }
    const end = idx + quote.length;
    for (let k = 0; k < suf.length && end + k < fullText.length; k++) {
      if (suf[k] === fullText[end + k]) score++;
      else break;
    }
    if (score > bestScore) {
      bestScore = score;
      best = idx;
    }
  }
  return [best, best + quote.length];
}

export function applyHighlights(
  root: HTMLElement,
  annos: NoteAnnotation[],
  activeId: string,
  hoverId: string,
  showResolved = false,
): { matched: Set<string>; tops: Record<string, number> } {
  for (const m of root.querySelectorAll("mark.anno-mark")) {
    const p = m.parentNode;
    if (!p) continue;
    while (m.firstChild) p.insertBefore(m.firstChild, m);
    p.removeChild(m);
    p.normalize();
  }
  const matched = new Set<string>();
  const tops: Record<string, number> = {};
  const { nodes, fullText } = collectText(root);
  const placed: { id: string; start: number; end: number; resolved: boolean }[] = [];
  for (const a of annos) {
    if ((!showResolved && a.resolved) || !a.quote) continue;
    const hit = locateAnchor(fullText, a);
    if (hit) placed.push({ id: a.id, start: hit[0], end: hit[1], resolved: a.resolved });
  }
  placed.sort((a, b) => a.start - b.start);
  const chosen: typeof placed = [];
  for (const item of placed) {
    if (!chosen.length || item.start >= chosen[chosen.length - 1]!.end) chosen.push(item);
  }
  for (let i = chosen.length - 1; i >= 0; i--) {
    const item = chosen[i]!;
    matched.add(item.id);
    for (let j = nodes.length - 1; j >= 0; j--) {
      const s = nodes[j]!;
      if (s.end <= item.start || s.start >= item.end) continue;
      const ls = Math.max(0, item.start - s.start);
      const le = Math.min(s.node.data.length, item.end - s.start);
      if (le <= ls) continue;
      let target = s.node;
      if (le < target.data.length) target.splitText(le);
      if (ls > 0) target = target.splitText(ls);
      const mark = document.createElement("mark");
      mark.className = "anno-mark";
      mark.dataset.annoId = item.id;
      if (item.id === "__draft__") mark.classList.add("is-draft");
      if (item.resolved) mark.classList.add("is-resolved");
      if (item.id === activeId) mark.classList.add("is-active");
      if (item.id === hoverId) mark.classList.add("is-hover");
      target.parentNode?.insertBefore(mark, target);
      mark.appendChild(target);
    }
  }
  const rootTop = root.getBoundingClientRect().top;
  for (const m of root.querySelectorAll<HTMLElement>("mark.anno-mark")) {
    const id = m.dataset.annoId;
    if (id && tops[id] === undefined) tops[id] = m.getBoundingClientRect().top - rootTop;
  }
  return { matched, tops };
}

export function layoutMarginCards(items: MarginItem[], gap = 10): Record<string, number> {
  const anchored = items
    .filter((i) => i.anchorTop !== undefined)
    .sort((a, b) => a.anchorTop! - b.anchorTop!);
  const detached = items.filter((i) => i.anchorTop === undefined);
  const result: Record<string, number> = {};
  let cursor = 0;
  for (const item of [...anchored, ...detached]) {
    const y = item.anchorTop !== undefined ? Math.max(cursor, Math.max(0, item.anchorTop)) : cursor;
    result[item.id] = y;
    cursor = y + (item.height || 92) + gap;
  }
  return result;
}
