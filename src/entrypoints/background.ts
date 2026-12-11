import { browser } from "wxt/browser";
import { createJob, db, interruptJobs, pruneWorkspaces } from "../lib/db";
import { getEpisode, isBilibiliVideoUrl } from "../lib/bilibili";
import { capture, snapshotNames, validateSnapshot } from "../lib/backup";
import { getSettings } from "../lib/settings";

export default defineBackground(() => {
  const dnrReady = browser.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1],
    addRules: [
      {
        id: 1,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "Referer", operation: "set", value: "https://www.bilibili.com/" },
            { header: "Origin", operation: "set", value: "https://www.bilibili.com" },
          ],
        },
        condition: {
          initiatorDomains: [browser.runtime.id],
          requestDomains: ["bilibili.com", "bilivideo.com", "bilivideo.cn", "hdslb.com"],
        },
      },
    ],
  });
  let opening: Promise<void> | undefined;
  async function ensureRunner() {
    await dnrReady;
    if (await browser.offscreen.hasDocument()) return;
    opening ||= browser.offscreen
      .createDocument({
        url: "/offscreen.html",
        reasons: ["WORKERS"],
        justification: "处理视频音轨、语音识别与笔记生成任务",
      })
      .finally(() => (opening = undefined));
    await opening;
  }
  // SW 空闲休眠后被入队消息唤醒时也会重跑启动代码，此刻新任务已写入，不能清队列
  const recover = async () => {
    if (!(await browser.offscreen.hasDocument())) await interruptJobs();
  };
  browser.runtime.onStartup.addListener(recover);
  browser.runtime.onInstalled.addListener(recover);
  const workspaceUrl = browser.runtime.getURL("/workspace.html");
  async function updateDueBadge() {
    const now = Date.now();
    const cards = await db.cards.toArray();
    const count = cards.filter((c) => !c.deleted && !c.suspended && c.dueAt <= now).length;
    await browser.action.setBadgeBackgroundColor({ color: "#1b6c80" }).catch(() => {});
    await browser.action
      .setBadgeText({ text: count ? (count > 99 ? "99+" : String(count)) : "" })
      .catch(() => {});
  }
  void updateDueBadge();
  // 每日一条到期提醒，默认关；9 点后、同一本地日只发一次
  async function maybeNotifyDue(count: number) {
    const when = new Date().setHours(9, 0, 0, 0);
    if (!count || Date.now() < when) return;
    const meta = await db.sync.get("due-notify");
    if ((meta?.updatedAt ?? 0) >= when) return;
    await db.sync.put({ id: "due-notify", updatedAt: Date.now() });
    await browser.notifications
      .create("due-digest", {
        type: "basic",
        iconUrl: browser.runtime.getURL("/icon/128.png"),
        title: "课记 · 今日复习",
        message: `有 ${count} 张闪卡到期待复习，点击进入复习。`,
      })
      .catch(() => {});
  }
  browser.notifications?.onClicked.addListener((id) => {
    if (id === "due-digest") void openWorkspaceTab("?view=due-cards");
  });
  const disableWorkspaceSidePanel = (tabId?: number, url?: string) => {
    if (tabId && url?.startsWith(workspaceUrl))
      void browser.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  };
  async function openWorkspaceTab(query = "") {
    const tab = await browser.tabs.create({ url: `${workspaceUrl}${query}`, active: false });
    if (!tab.id) return;
    await browser.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {});
    await browser.tabs.update(tab.id, { active: true });
  }
  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "settings") return getSettings();
    if (message?.type === "badge") return updateDueBadge();
    if (message?.type === "enqueue")
      return ensureRunner().then(() => browser.runtime.sendMessage({ type: "run" }));
    if (message?.type === "openWorkspace") {
      void openWorkspaceTab(
        typeof message.query === "string" && message.query.startsWith("?") ? message.query : "",
      );
      return Promise.resolve(true);
    }
    if (message?.type === "idle")
      return updateDueBadge().then(() => browser.offscreen.closeDocument());
  });
  void browser.alarms.create("auto-sync", { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== "auto-sync") return;
    await updateDueBadge();
    const settings = await getSettings();
    if (settings.study.dailyNotify) {
      const now = Date.now();
      // prettier-ignore
      const due = (await db.cards.toArray()).filter((c) => !c.deleted && !c.suspended && c.dueAt <= now);
      await maybeNotifyDue(due.length);
    }
    const config = settings.webdav;
    if (!config.auto || !config.url) return;
    if (
      await db.jobs
        .where("kind")
        .equals("sync")
        .and((j) => j.state === "queued" || j.state === "running")
        .first()
    )
      return;
    const base = (await db.sync.get("webdav"))?.baseline;
    const local = await capture();
    const rows = (v: typeof local) => JSON.stringify(snapshotNames.map((n) => v[n]));
    if (base && rows(local) === rows(validateSnapshot(JSON.parse(base)))) return;
    await db.jobs.add(createJob({ kind: "sync" }));
    await ensureRunner();
    await browser.runtime.sendMessage({ type: "run" });
  });
  const openWorkspace = (error?: unknown) =>
    void openWorkspaceTab(error ? `?error=${encodeURIComponent(String(error))}` : "");
  browser.tabs.onUpdated.addListener(async (tabId, { url }, tab) => {
    disableWorkspaceSidePanel(tabId, url || tab.url);
    if (!isBilibiliVideoUrl(url)) return;
    const latest = (await db.workspaces.toArray())
      .filter((w) => w.tabId === tabId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const episode = latest && (await getEpisode(url!).catch(() => undefined));
    if (!latest || !episode || episode.id === latest.episodeId) return;
    await db.episodes.put(episode);
    await db.workspaces.update(latest.id, { episodeId: episode.id });
  });
  browser.tabs.onActivated.addListener(({ tabId }) => {
    void browser.tabs
      .get(tabId)
      .then((t) => disableWorkspaceSidePanel(tabId, t.url))
      .catch(() => {});
  });
  browser.action.onClicked.addListener((tab) => {
    if (!isBilibiliVideoUrl(tab.url)) return openWorkspace();
    if (!tab.id) return openWorkspace("找不到当前标签页。");
    const tabId = tab.id;
    const workspaceId = crypto.randomUUID();
    void browser.sidePanel
      .setOptions({ tabId, path: `sidepanel.html?workspace=${workspaceId}`, enabled: true })
      .catch(() => {});
    void browser.sidePanel
      .open({ tabId })
      .then(async () => {
        const episode = await getEpisode(tab.url!);
        await db.episodes.put(episode);
        await db.workspaces.put({
          id: workspaceId,
          episodeId: episode.id,
          tabId,
          createdAt: Date.now(),
        });
        void pruneWorkspaces();
      })
      .catch(openWorkspace);
  });
});
