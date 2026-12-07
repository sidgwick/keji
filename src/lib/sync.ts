import { db } from "./db";
import { capture, importSnapshot, validateSnapshot, snapshotNames, type Snapshot } from "./backup";
import type { WebdavConfig } from "./types";
import { encodeBase64 } from "./encoding";

const byId = (s: Snapshot | undefined, k: (typeof snapshotNames)[number]) =>
  new Map(((s?.[k] as { id: string }[]) || []).map((r) => [r.id, r]));

export function merge(
  local: Snapshot,
  remote: Snapshot,
  base?: Snapshot,
): { snapshot: Snapshot; conflicts: string[] } {
  const output = { version: 1 as const, exportedAt: Date.now() } as Snapshot;
  const conflicts: string[] = [];
  const equal = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  for (const name of snapshotNames) {
    const a = byId(local, name);
    const b = byId(remote, name);
    const old = byId(base, name);
    const rows: { id: string }[] = [];
    for (const id of new Set([...a.keys(), ...b.keys(), ...old.keys()])) {
      const left = a.get(id);
      const right = b.get(id);
      const before = old.get(id);
      const localChanged = !equal(left, before);
      if (localChanged && !equal(right, before) && !equal(left, right))
        conflicts.push(`${name}:${id}`);
      if (localChanged ? left : right) rows.push((localChanged ? left : right)!);
    }
    (output as unknown as Record<string, unknown>)[name] = rows;
  }
  return { snapshot: output, conflicts };
}

export const authorization = (c: WebdavConfig) =>
  `Basic ${encodeBase64(new TextEncoder().encode(`${c.username}:${c.password}`))}`;

export async function syncWebdav(
  config: WebdavConfig,
  direction: "both" | "pull" | "upload" = "both",
): Promise<string> {
  if (!config.url) throw new Error("请先填写 WebDAV 文件地址。");
  const url = new URL(config.url);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("WebDAV 地址必须使用 HTTPS；本机服务可使用 HTTP。");
  const headers = { Authorization: authorization(config) };
  const state = await db.sync.get("webdav");
  const knownConditional = state?.url === url.href ? state.conditional : undefined;
  const base = state?.baseline ? validateSnapshot(JSON.parse(state.baseline)) : undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const local = await capture();
    const fetched = await fetch(url, { headers, cache: "no-store" });
    if (!fetched.ok && fetched.status !== 404)
      throw new Error(`WebDAV 读取失败：HTTP ${fetched.status}`);
    const remote =
      fetched.status === 404
        ? (Object.assign(
            { ...local },
            Object.fromEntries(snapshotNames.map((n) => [n, []])),
          ) as Snapshot)
        : validateSnapshot(await fetched.json());
    const etag = fetched.headers.get("ETag");
    if (fetched.ok && !etag) throw new Error("服务器没有提供 ETag，不能安全地双向同步。");
    const { snapshot, conflicts } = merge(local, remote, base);
    if (conflicts.length)
      await db.sync.put({
        id: `conflict:${Date.now()}`,
        baseline: JSON.stringify(remote),
        updatedAt: Date.now(),
      });
    let baseline: unknown = remote;
    let conditional = knownConditional;
    let msg = `已拉取合并；${conflicts.length} 项冲突的远端快照已保留。`;
    if (direction !== "pull") {
      const put = (ifHdr: Record<string, string>) =>
        fetch(url, {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json", ...ifHdr },
          body: JSON.stringify(snapshot),
        });
      const response = await put(etag ? { "If-Match": etag } : { "If-None-Match": "*" });
      if (response.status === 412) continue;
      if (!response.ok) throw new Error(`WebDAV 上传失败：HTTP ${response.status}`);
      conditional = knownConditional ?? !(await put({ "If-Match": '"stale"' })).ok;
      baseline = snapshot;
      const warn = conditional
        ? ""
        : " 注意：服务器忽略 If-Match，未提供并发保护，请避免多设备同时写入。";
      msg = `同步完成；${conflicts.length} 项冲突的远端快照已保留。${warn}`;
    }
    await importSnapshot(merge(await capture(), snapshot, local).snapshot, true, false);
    await db.sync.put({
      id: "webdav",
      url: url.href,
      baseline: JSON.stringify(baseline),
      ...(conditional === undefined ? {} : { conditional }),
      updatedAt: Date.now(),
    });
    return msg;
  }
  throw new Error("远端在同步期间持续变化，请稍后重试。");
}
