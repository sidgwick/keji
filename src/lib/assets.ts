import JSZip from "jszip";
import { db } from "./db";
import type { Note } from "./types";

export async function addImage(file: File): Promise<string> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
    throw new Error("只支持 PNG、JPEG、WebP 图片。");
  const bytes = await file.arrayBuffer();
  const digest = [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  ]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  const existing = await db.assets.where("digest").equals(digest).first();
  if (existing) return existing.id;
  const id = crypto.randomUUID();
  await db.assets.put({
    id,
    blob: new Blob([bytes], { type: file.type }),
    mime: file.type,
    digest,
  });
  return id;
}

export async function noteZip(note: Note): Promise<Blob> {
  const zip = new JSZip();
  let markdown = note.markdown;
  const ids = [
    ...new Set(
      [...markdown.matchAll(/asset:([0-9a-f-]{36})/g)].map(
        (match) => match[1]!,
      ),
    ),
  ];
  for (const id of ids) {
    const asset = await db.assets.get(id);
    if (!asset) throw new Error(`笔记引用的图片 ${id} 不存在。`);
    const extension =
      asset.mime === "image/png"
        ? "png"
        : asset.mime === "image/webp"
          ? "webp"
          : "jpg";
    const path = `images/${id}.${extension}`;
    zip.file(path, asset.blob);
    markdown = markdown.replaceAll(`asset:${id}`, path);
  }
  zip.file("note.md", markdown);
  return zip.generateAsync({ type: "blob" });
}
