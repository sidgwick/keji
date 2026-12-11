import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";

const events: Record<string, ((...a: unknown[]) => unknown)[]> = {};
const on = (name: string) => ({
  addListener: (f: (...a: unknown[]) => unknown) => (events[name] ??= []).push(f),
});
// prettier-ignore
const fire = (name: string, ...args: unknown[]) => Promise.all((events[name] ?? []).map((f) => f(...args)));

const notifyCreate = vi.fn(async () => "due-digest");
vi.mock("wxt/browser", () => ({
  browser: {
    declarativeNetRequest: { updateDynamicRules: async () => {} },
    offscreen: { hasDocument: async () => false },
    runtime: {
      id: "test",
      getURL: (p: string) => `chrome-extension://test${p}`,
      onMessage: on("message"),
      onStartup: on("startup"),
      onInstalled: on("installed"),
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async () => {},
      onClicked: on("action"),
    },
    sidePanel: { setOptions: async () => {} },
    tabs: { onUpdated: on("tabUpdated"), onActivated: on("tabActivated") },
    alarms: { create: async () => {}, onAlarm: on("alarm") },
    notifications: { create: notifyCreate, onClicked: on("notifyClick") },
    storage: { local: { get: async () => ({ settings: storedSettings }) } },
  },
}));
let storedSettings: unknown;
vi.stubGlobal("defineBackground", (f: () => void) => f());

const { db, createJob } = await import("./db");
const { createCard } = await import("./learn");
await import("../entrypoints/background");

it("SW 空闲重启不清队列，浏览器启动才标记中断任务", async () => {
  await db.jobs.add(createJob({ kind: "note" }));
  // 模块导入即模拟 SW 被入队消息唤醒：queued 任务必须原样保留
  expect((await db.jobs.toArray())[0]!.state).toBe("queued");
  await fire("startup");
  expect((await db.jobs.toArray())[0]!.state).toBe("interrupted");
});

it("到期通知默认关；开启后每日最多一条", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const alarm = () => fire("alarm", { name: "auto-sync" });
  try {
    vi.setSystemTime(new Date(2026, 11, 10, 10, 0));
    await createCard("e", "问题", "答案");
    await alarm();
    expect(notifyCreate).not.toHaveBeenCalled();
    storedSettings = { study: { dailyNotify: true } };
    await alarm();
    await alarm(); // 同日重复闹钟不再发
    expect(notifyCreate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(2026, 11, 11, 8, 0));
    await alarm();
    expect(notifyCreate).toHaveBeenCalledTimes(1); // 次日 9 点前不打扰
    vi.setSystemTime(new Date(2026, 11, 11, 9, 30));
    await alarm();
    expect(notifyCreate).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
