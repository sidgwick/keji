import type { Episode, Segment } from "./types";

export const BILIBILI_MATCHES = [
  "https://www.bilibili.com/video/*",
  "https://www.bilibili.com/list/*",
];
export const isBilibiliVideoUrl = (url?: string) =>
  !!url && /bilibili\.com\/(video\/|list\/.*[?&]bvid=BV)/i.test(url);
export const cleanTabTitle = (title: string) => title.replace(/[_-]\s*哔哩哔哩.*$/i, "").trim();

type Page = { cid: number; page: number; part: string; duration: number };
type View = { bvid: string; title: string; duration: number; pages: Page[] };

async function api<T>(url: string, label: string): Promise<T> {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) throw new Error(`${label}：HTTP ${response.status}`);
  const result = (await response.json()) as { code: number; message: string; data: T };
  if (result.code !== 0) throw new Error(result.message || label);
  return result.data;
}

// 输入就地校验：返回中文问题文案，合法返回 ""；短链需联网解析，放行
export function linkIssue(input: string): string {
  const raw = input.trim();
  if (!raw || /^BV[\w]+$/i.test(raw) || /b23\.tv/i.test(raw)) return "";
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return "请输入有效的 Bilibili 视频链接或 BV 号。";
  }
  if (!/(^|\.)bilibili\.com$/.test(url.hostname))
    return "只支持 bilibili.com 链接、b23.tv 短链或 BV 号。";
  return bvidOf(url) ? "" : "链接里没有视频号，请粘贴视频播放页链接。";
}

async function resolveVideoUrl(input: string): Promise<URL> {
  const raw = input.trim();
  if (/^BV[\w]+$/i.test(raw)) return new URL(`https://www.bilibili.com/video/${raw}`);
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error("请输入有效的 Bilibili 视频链接或 BV 号。");
  }
  if (/(^|\.)b23\.tv$/i.test(url.hostname)) {
    try {
      const res = await fetch(url.href, { redirect: "follow" });
      if (!res.ok) throw new Error();
      url = new URL(res.url);
    } catch {
      throw new Error("短链解析失败，请粘贴完整 bilibili.com 链接或 BV 号。");
    }
  }
  return url;
}

function bvidOf(url: URL): string | undefined {
  if (/^\/list\//.test(url.pathname))
    return url.searchParams.get("bvid")?.match(/^(BV[\w]+)$/i)?.[1];
  return url.pathname.match(/\/video\/(BV[\w]+)/i)?.[1];
}

function bvidFromUrl(url: URL): string {
  if (!/(^|\.)bilibili\.com$/.test(url.hostname))
    throw new Error("请输入 Bilibili 视频链接或 BV 号。");
  const bvid = bvidOf(url);
  if (!bvid) throw new Error("链接中没有 BVID。");
  return bvid;
}

export async function getEpisode(input: string): Promise<Episode> {
  const url = await resolveVideoUrl(input);
  const bvid = bvidFromUrl(url);
  const view = await api<View>(
    `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    "视频信息请求失败",
  );
  const requestedPage = Number(url.searchParams.get("p") || 1);
  const selected = view.pages.find((page) => page.page === requestedPage) || view.pages[0];
  if (!selected) throw new Error("视频没有可用分集。");
  return {
    id: `${bvid}:${selected.cid}`,
    bvid,
    cid: selected.cid,
    page: selected.page,
    title: view.pages.length > 1 ? selected.part : view.title,
    courseTitle: view.title,
    duration: selected.duration || view.duration,
    pages: view.pages.map((p) => ({
      cid: p.cid,
      page: p.page,
      title: p.part,
      duration: p.duration,
    })),
    url: `https://www.bilibili.com/video/${bvid}/?p=${selected.page}`,
  };
}

export async function getPlatformTranscript(
  episode: Episode,
  language = "",
): Promise<{
  languages: { id: string; name: string }[];
  language: string;
  segments: Segment[];
} | null> {
  const query = new URLSearchParams({ bvid: episode.bvid, cid: String(episode.cid) });
  const data = await api<{
    subtitle?: { subtitles?: { subtitle_url: string; lan: string; lan_doc: string }[] };
  }>(`https://api.bilibili.com/x/player/wbi/v2?${query}`, "字幕信息请求失败");
  const subtitles = data.subtitle?.subtitles || [];
  const subtitle = subtitles.find((item) => item.lan === language) || subtitles[0];
  if (!subtitle) return null;
  const url = new URL(
    subtitle.subtitle_url.startsWith("//")
      ? `https:${subtitle.subtitle_url}`
      : subtitle.subtitle_url,
  );
  if (url.protocol !== "https:" || !/(^|\.)(hdslb\.com|bilibili\.com)$/.test(url.hostname))
    throw new Error("字幕地址不在可信域名内。");
  const body = await fetch(url, { credentials: "include" });
  if (!body.ok) throw new Error(`字幕下载失败：HTTP ${body.status}`);
  const json = (await body.json()) as { body?: { from: number; to: number; content: string }[] };
  return {
    languages: subtitles.map(({ lan, lan_doc }) => ({ id: lan, name: lan_doc })),
    language: subtitle.lan,
    segments: (json.body || [])
      .filter((r) => r.content.trim())
      .map((r) => ({ start: r.from, end: r.to, text: r.content.trim() })),
  };
}

const trustedMediaUrl = (raw: string) => {
  const url = new URL(raw);
  return (
    url.protocol === "https:" && /(^|\.)(bilivideo\.(com|cn)|bilibili\.com)$/.test(url.hostname)
  );
};

export async function getMediaTracks(episode: Episode, kind: "audio" | "video"): Promise<string[]> {
  const query = new URLSearchParams({
    bvid: episode.bvid,
    cid: String(episode.cid),
    fnval: "16",
    qn: "64",
  });
  const data = await api<{
    dash?: Record<
      string,
      { baseUrl: string; backupUrl?: string[]; bandwidth: number; codecs?: string }[] | undefined
    >;
  }>(`https://api.bilibili.com/x/player/playurl?${query}`, "媒体信息请求失败");
  const selected = data.dash?.[kind]
    ?.filter(
      (item) =>
        trustedMediaUrl(item.baseUrl) &&
        (kind === "audio" || !item.codecs || /^avc1|^av01/.test(item.codecs)),
    )
    .toSorted((a, b) => a.bandwidth - b.bandwidth)[0];
  const urls = selected
    ? [...new Set([selected.baseUrl, ...(selected.backupUrl || [])].filter(trustedMediaUrl))]
    : [];
  if (!urls.length)
    throw new Error(`此视频没有可用的已授权${kind === "audio" ? "音轨" : "视频轨"}地址。`);
  return urls;
}
