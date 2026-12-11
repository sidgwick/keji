import { db, type Revision } from "./db";
import { encodeBase64 } from "./encoding";
import { normalizeSettings, sanitizeSettings } from "./settings";
import type {
  ChatThread,
  Episode,
  Note,
  Quiz,
  Review,
  Settings,
  StudyCard,
  Transcript,
} from "./types";

export type Snapshot = {
  version: 1;
  exportedAt: number;
  episodes: Episode[];
  transcripts: Transcript[];
  notes: Note[];
  revisions: Revision[];
  quizzes: Quiz[];
  cards: StudyCard[];
  reviews: Review[];
  chats: ChatThread[];
  assets: { id: string; mime: string; digest: string; data: string; episodeId?: string }[];
  settings?: Settings;
  theme?: "auto" | "light" | "dark";
};
export type CaptureOptions = {
  settings?: Settings;
  includeSecrets?: boolean;
  theme?: Snapshot["theme"];
};
export const snapshotNames = [
  "episodes",
  "transcripts",
  "notes",
  "revisions",
  "quizzes",
  "cards",
  "reviews",
  "chats",
  "assets",
] as const;

export async function capture(options?: CaptureOptions): Promise<Snapshot> {
  const assets = await Promise.all(
    (await db.assets.filter((item) => !item.mediaType).toArray()).map(async (item) => ({
      id: item.id,
      mime: item.mime,
      digest: item.digest,
      data: encodeBase64(new Uint8Array(await item.blob.arrayBuffer())),
      ...(item.episodeId && { episodeId: item.episodeId }),
    })),
  );
  return {
    version: 1,
    exportedAt: Date.now(),
    episodes: await db.episodes.toArray(),
    transcripts: await db.transcripts.toArray(),
    notes: await db.notes.toArray(),
    revisions: await db.revisions.toArray(),
    quizzes: await db.quizzes.toArray(),
    cards: await db.cards.toArray(),
    reviews: await db.reviews.toArray(),
    chats: await db.chats.toArray(),
    assets,
    ...(options?.settings && {
      settings: sanitizeSettings(options.settings, !!options.includeSecrets),
      ...(options.theme && { theme: options.theme }),
    }),
  };
}

export function validateSnapshot(value: unknown): Snapshot {
  if (!value || typeof value !== "object") throw new Error("备份不是对象。");
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) throw new Error("不支持此备份版本。");
  const data = raw.chats === undefined ? { ...raw, chats: [] } : raw;
  for (const name of snapshotNames) {
    const rows = data[name];
    if (
      !Array.isArray(rows) ||
      rows.some((row) => !row || typeof row !== "object" || typeof row.id !== "string")
    )
      throw new Error(`备份中的 ${name} 记录无效。`);
    if (new Set(rows.map((row) => row.id)).size !== rows.length)
      throw new Error(`备份中的 ${name} 有重复 ID。`);
  }
  for (const note of data.notes as Note[])
    if (typeof note.markdown !== "string" || typeof note.revision !== "number")
      throw new Error("备份中的笔记无效。");
  for (const asset of data.assets as Snapshot["assets"])
    if (typeof asset.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(asset.data))
      throw new Error("备份中的图片无效。");
  if (data.settings !== undefined) data.settings = normalizeSettings(data.settings);
  if (data.theme !== undefined && !["auto", "light", "dark"].includes(data.theme as string))
    throw new Error("备份中的主题设置无效。");
  return data as Snapshot;
}

export async function importSnapshot(
  snapshot: Snapshot,
  replace = false,
  saveRestore = true,
): Promise<void> {
  const valid = validateSnapshot(snapshot);
  const restore = saveRestore ? JSON.stringify(await capture()) : "";
  const assets = valid.assets.map((i) => ({
    id: i.id,
    mime: i.mime,
    digest: i.digest,
    blob: new Blob([Uint8Array.from(atob(i.data), (c) => c.charCodeAt(0))], { type: i.mime }),
    ...(i.episodeId && { episodeId: i.episodeId }),
  }));
  const tables = snapshotNames.map((name) => db.table(name));
  await db.transaction("rw", [...tables, db.sync], async () => {
    if (saveRestore)
      await db.sync.put({ id: `restore:${Date.now()}`, baseline: restore, updatedAt: Date.now() });
    for (const name of snapshotNames) {
      const table = db.table(name);
      if (replace) {
        if (name === "assets") await db.assets.filter((item) => !item.mediaType).delete();
        else await table.clear();
        await table.bulkPut(name === "assets" ? assets : valid[name]);
        continue;
      }
      if (name === "notes" || name === "transcripts" || name === "quizzes" || name === "chats") {
        const existing = new Map(
          ((await table.toArray()) as { id: string; updatedAt?: number }[]).map((r) => [
            r.id,
            r.updatedAt ?? 0,
          ]),
        );
        const rows = (valid[name] as { id: string; updatedAt?: number }[]).filter(
          (r) => !existing.has(r.id) || (r.updatedAt ?? 0) > existing.get(r.id)!,
        );
        if (rows.length) await table.bulkPut(rows);
      } else if (name === "cards") {
        const cardReviewAt = (card: StudyCard) => {
          const last = (card.state as { lastReviewAt?: string | number | Date | null } | undefined)
            ?.lastReviewAt;
          const time = last ? new Date(last).getTime() : 0;
          return Number.isFinite(time) ? time : 0;
        };
        const existing = new Map((await db.cards.toArray()).map((r) => [r.id, r]));
        const rows = valid.cards.filter((r) => {
          const local = existing.get(r.id);
          return (
            !local || (!(local.deleted && !r.deleted) && cardReviewAt(r) > cardReviewAt(local))
          );
        });
        if (rows.length) await table.bulkPut(rows);
      } else await table.bulkPut(name === "assets" ? assets : valid[name]);
    }
  });
}
