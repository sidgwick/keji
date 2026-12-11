import Dexie, { type EntityTable } from "dexie";
import type {
  ChatThread,
  Episode,
  Job,
  Note,
  Quiz,
  Review,
  StudyCard,
  Transcript,
  Workspace,
} from "./types";

export type Revision = {
  id: string;
  noteId: string;
  title: string;
  markdown: string;
  createdAt: number;
};
export type Asset = {
  id: string;
  blob: Blob;
  mime: string;
  digest: string;
  episodeId?: string;
  mediaType?: "audio" | "video" | "clip" | "combined";
};
type SyncState = {
  id: string;
  baseline?: string;
  url?: string;
  conditional?: boolean;
  updatedAt: number;
};

const STORES = {
  episodes: "id,bvid,cid",
  workspaces: "id,episodeId",
  transcripts: "id,episodeId,updatedAt",
  notes: "id,episodeId,kind,updatedAt,deleted",
  revisions: "id,noteId,createdAt",
  quizzes: "id,episodeId",
  cards: "id,episodeId,dueAt,deleted",
  reviews: "id,cardId,at",
  assets: "id,digest,episodeId",
  jobs: "id,kind,state,episodeId",
  sync: "id",
};

export const db = new Dexie("keji-note") as Dexie & {
  episodes: EntityTable<Episode, "id">;
  workspaces: EntityTable<Workspace, "id">;
  transcripts: EntityTable<Transcript, "id">;
  notes: EntityTable<Note, "id">;
  revisions: EntityTable<Revision, "id">;
  quizzes: EntityTable<Quiz, "id">;
  cards: EntityTable<StudyCard, "id">;
  reviews: EntityTable<Review, "id">;
  assets: EntityTable<Asset, "id">;
  jobs: EntityTable<Job, "id">;
  sync: EntityTable<SyncState, "id">;
  chats: EntityTable<ChatThread, "id">;
};

db.version(1).stores(STORES);
db.version(2).stores({ ...STORES, chats: "id,episodeId,updatedAt" });
db.version(3).stores({ assets: "id,digest,episodeId" });

db.on(
  "ready",
  async (vipDb) => {
    if (!(await Dexie.exists("bbbnote"))) return;
    const legacy = new Dexie("bbbnote");
    try {
      await legacy.open();
      for (const table of legacy.tables) {
        const target = vipDb.tables.find((t) => t.name === table.name);
        if (!target || (await target.count())) continue;
        const rows = await table.toArray();
        if (rows.length) await target.bulkPut(rows);
      }
    } finally {
      legacy.close();
    }
    await Promise.race([
      Dexie.delete("bbbnote").catch(() => {}),
      new Promise((r) => setTimeout(r, 300)),
    ]);
  },
  true,
);

export async function saveNote(
  note: Note,
  expectedRevision: number,
  jobId?: string,
): Promise<Note> {
  const tables = [db.notes, db.revisions, ...(jobId ? [db.jobs] : [])];
  return db.transaction("rw", tables, async () => {
    if (jobId && (await db.jobs.get(jobId))?.state !== "running")
      throw new Error("生成任务已取消，候选内容没有覆盖笔记。");
    const current = await db.notes.get(note.id);
    if ((current?.revision ?? 0) !== expectedRevision)
      throw new Error("笔记已被其他窗口更新，请重新载入。");
    if (current && (current.title !== note.title || current.markdown !== note.markdown))
      await db.revisions.put({
        id: crypto.randomUUID(),
        noteId: note.id,
        title: current.title,
        markdown: current.markdown,
        createdAt: Date.now(),
      });
    const updated = { ...note, revision: expectedRevision + 1, updatedAt: Date.now() };
    await db.notes.put(updated);
    return updated;
  });
}

export async function clearAllLocalDb(): Promise<void> {
  await db.transaction("rw", db.tables, async () => {
    const sync = await db.sync.get("webdav");
    for (const table of db.tables) await table.clear();
    // 保留 WebDAV 同步基线：清空后本地行相对基线即为“已删除”，
    // 下次同步会把删除推送到远端，而不是把远端数据重新拉回本机。
    if (sync) await db.sync.put(sync);
  });
}

export async function deleteEpisodeData(epIds: string[]): Promise<void> {
  if (!epIds.length) return;
  await db.transaction("rw", db.tables, async () => {
    const noteIds = await db.notes.where("episodeId").anyOf(epIds).primaryKeys();
    const cardIds = await db.cards.where("episodeId").anyOf(epIds).primaryKeys();
    await db.revisions.where("noteId").anyOf(noteIds).delete();
    await db.reviews.where("cardId").anyOf(cardIds).delete();
    const byEpisode = [
      db.assets,
      db.workspaces,
      db.transcripts,
      db.notes,
      db.quizzes,
      db.cards,
      db.jobs,
      db.chats,
    ];
    for (const table of byEpisode) await table.where("episodeId").anyOf(epIds).delete();
    await db.episodes.bulkDelete(epIds);
  });
}

export function createJob(fields: Pick<Job, "kind"> & Partial<Job>, now = Date.now()): Job {
  return {
    id: crypto.randomUUID(),
    state: "queued",
    stage: "排队中",
    completed: 0,
    total: 0,
    createdAt: now,
    updatedAt: now,
    ...fields,
  };
}

export async function pruneWorkspaces(keep = 20): Promise<void> {
  const all = await db.workspaces.toArray();
  if (all.length <= keep) return;
  const expired = all
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(keep)
    .map((i) => i.id);
  await db.workspaces.bulkDelete(expired);
}

export async function interruptJobs(): Promise<void> {
  const pending = await db.jobs.where("state").anyOf("running", "queued").toArray();
  if (!pending.length) return;
  const noteIds = pending.map((j) => j.noteId).filter((id): id is string => !!id);
  await db.transaction("rw", db.jobs, db.notes, async () => {
    await db.jobs.bulkPut(
      pending.map((j) => ({
        ...j,
        state: "interrupted" as const,
        stage: "浏览器上次退出时中断，请重试。",
      })),
    );
    for (const note of await db.notes.bulkGet(noteIds)) {
      if (note) {
        await db.notes.update(note.id, {
          state: note.markdown ? "done" : "interrupted",
          updatedAt: Date.now(),
        });
      }
    }
  });
}
