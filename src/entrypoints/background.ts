import { browser } from "wxt/browser";
import { createJob, db, interruptJobs, pruneWorkspaces } from "../lib/db";
import { getEpisode, isBilibiliVideoUrl } from "../lib/bilibili";
import { capture, snapshotNames, validateSnapshot } from "../lib/backup";
import { getSettings } from "../lib/settings";

export default defineBackground(() => {
  const dnrReady = browser.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1],
    addRules: [{
      id: 1, priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [
        { header: "Referer", operation: "set", value: "https://www.bilibili.com/" },
        { header: "Origin", operation: "set", value: "https://www.bilibili.com" },
      ] },
      condition: { initiatorDomains: [browser.runtime.id], requestDomains: ["bilibili.com", "bilivideo.com", "bilivideo.cn", "hdslb.com"] },
    }],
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
  void browser.offscreen.hasDocument().then(async (exists) => {
    if (!exists) await interruptJobs();
  });
  const workspaceUrl = browser.runtime.getURL("/workspace.html");
  function disableWorkspaceSidePanel(tabId?: number, url?: string): void {
    if (tabId && url?.startsWith(workspaceUrl))
      void browser.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  }
  async function openWorkspaceTab(query = "") {
    const tab = await browser.tabs.create({ url: `${workspaceUrl}${query}`, active: false });
    if (!tab.id) return;
    await browser.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {});
    await browser.tabs.update(tab.id, { active: true });
  }
  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "settings") return getSettings();
    if (message?.type === "enqueue")
      return ensureRunner().then(() =>
        browser.runtime.sendMessage({ type: "run" }),
      );
    if (message?.type === "openWorkspace") {
      const q = typeof message.query === "string" && message.query.startsWith("?") ? message.query : "";
      void openWorkspaceTab(q);
      return Promise.resolve(true);
    }
    if (message?.type === "idle") return browser.offscreen.closeDocument();
  });
  void browser.alarms.create("auto-sync", { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== "auto-sync") return;
    const config = (await getSettings()).webdav;
    if (!config.auto || !config.url) return;
    if (
      await db.jobs
        .where("kind")
        .equals("sync")
        .and((job) => job.state === "queued" || job.state === "running")
        .first()
    )
      return;
    const base = (await db.sync.get("webdav"))?.baseline;
    const local = await capture();
    const rows = (value: typeof local) =>
      JSON.stringify(snapshotNames.map((name) => value[name]));
    if (base && rows(local) === rows(validateSnapshot(JSON.parse(base))))
      return;
    await db.jobs.add(createJob({ kind: "sync" }));
    await ensureRunner();
    await browser.runtime.sendMessage({ type: "run" });
  });
  function openWorkspace(error?: unknown): void {
    const query = error ? `?error=${encodeURIComponent(String(error))}` : "";
    void openWorkspaceTab(query);
  }
  browser.tabs.onUpdated.addListener(async (tabId, { url }, tab) => {
    disableWorkspaceSidePanel(tabId, url || tab.url);
    if (!isBilibiliVideoUrl(url)) return;
    const latest = (await db.workspaces.toArray()).filter((w) => w.tabId === tabId).sort((a, b) => b.createdAt - a.createdAt)[0];
    const episode = latest && await getEpisode(url!).catch(() => undefined);
    if (!latest || !episode || episode.id === latest.episodeId) return;
    await db.episodes.put(episode);
    await db.workspaces.update(latest.id, { episodeId: episode.id });
  });
  browser.tabs.onActivated.addListener(({ tabId }) => {
    void browser.tabs.get(tabId).then((t) => disableWorkspaceSidePanel(tabId, t.url)).catch(() => {});
  });
  browser.action.onClicked.addListener((tab) => {
    if (!isBilibiliVideoUrl(tab.url)) return openWorkspace();
    if (!tab.id) return openWorkspace("找不到当前标签页。");
    const tabId = tab.id;
    const workspaceId = crypto.randomUUID();
    void browser.sidePanel
      .setOptions({
        tabId,
        path: `sidepanel.html?workspace=${workspaceId}`,
        enabled: true,
      })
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
