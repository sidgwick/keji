import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";

const listeners: ((m: unknown) => void)[] = [];
vi.mock("wxt/browser", () => ({
  browser: {
    runtime: {
      onMessage: { addListener: (f: (m: unknown) => void) => listeners.push(f) },
      sendMessage: async () => {},
    },
    storage: { local: { get: async () => ({}) } },
  },
}));

let release: () => void = () => {};
const gate = () => new Promise<void>((r) => (release = r));
const syncWebdav = vi.fn(async () => {
  await gate();
  return "ok";
});
vi.mock("./sync", async () => ({ ...(await vi.importActual<object>("./sync")), syncWebdav }));

const { db } = await import("./db");
const { createJob } = await import("./db");
await import("../entrypoints/offscreen/main");

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete();
  await db.open();
});

it("任务行被删除后，后台不会把它写回来，也不会留下完成状态", async () => {
  const job = createJob({ kind: "sync" });
  await db.jobs.add(job);
  listeners.forEach((f) => f({ type: "run" }));
  await vi.waitFor(() => expect(syncWebdav).toHaveBeenCalled());
  await db.jobs.delete(job.id);
  release();
  await vi.waitFor(async () => expect(await db.jobs.get(job.id)).toBeUndefined());
  expect(await db.jobs.count()).toBe(0);
});
