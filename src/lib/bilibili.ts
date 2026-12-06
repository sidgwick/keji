import type { Episode, Segment } from "./types";

export const BILIBILI_MATCHES = ["https://www.bilibili.com/video/*", "https://www.bilibili.com/list/*"];
export const isBilibiliVideoUrl = (url?: string) => !!url && /bilibili\.com\/(video\/|list\/.*[?&]bvid=BV)/i.test(url);

type Page = { cid: number; page: number; part: string; duration: number };
type View = { bvid: string; title: string; duration: number; pages: Page[] };

async function api<T>(url: string, label: string): Promise<T> {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) throw new Error(`${label}：HTTP ${response.status}`);
  const result = (await response.json()) as {
    code: number;
    message: string;
    data: T;
  };
  if (result.code !== 0) throw new Error(result.message || label);
  return result.data;
}

function bvidFromUrl(input: string): string {
  const url = new URL(input);
  if (!/(^|\.)bilibili\.com$/.test(url.hostname))
    throw new Error("请输入 Bilibili 视频链接。");
  const bvid =
    url.pathname.match(/\/video\/(BV[\w]+)/i)?.[1] ||
    (/^\/list\//.test(url.pathname) ? url.searchParams.get("bvid")?.match(/^(BV[\w]+)$/i)?.[1] : undefined);
  if (!bvid) throw new Error("链接中没有 BVID。");
  return bvid;
}

export async function getEpisode(input: string): Promise<Episode> {
  const bvid = bvidFromUrl(input);
  const view = await api<View>(
    `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    "视频信息请求失败",
  );
  const requestedPage = Number(new URL(input).searchParams.get("p") || 1);
  const selected =
    view.pages.find((page) => page.page === requestedPage) || view.pages[0];
  if (!selected) throw new Error("视频没有可用分集。");
  return {
    id: `${bvid}:${selected.cid}`,
    bvid,
    cid: selected.cid,
    page: selected.page,
    title: view.pages.length > 1 ? selected.part : view.title,
    courseTitle: view.title,
    duration: selected.duration || view.duration,
    pages: view.pages.map((page) => ({
      cid: page.cid,
      page: page.page,
      title: page.part,
      duration: page.duration,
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
  const query = new URLSearchParams({
    bvid: episode.bvid,
    cid: String(episode.cid),
  });
  const data = await api<{
    subtitle?: {
      subtitles?: { subtitle_url: string; lan: string; lan_doc: string }[];
    };
  }>(
    `https://api.bilibili.com/x/player/wbi/v2?${query}`,
    "字幕信息请求失败",
  );
  const subtitles = data.subtitle?.subtitles || [];
  const subtitle =
    subtitles.find((item) => item.lan === language) || subtitles[0];
  if (!subtitle) return null;
  const url = new URL(
    subtitle.subtitle_url.startsWith("//")
      ? `https:${subtitle.subtitle_url}`
      : subtitle.subtitle_url,
  );
  if (url.protocol !== "https:" || !/(^|\.)(hdslb\.com|bilibili\.com)$/.test(url.hostname)) throw new Error("字幕地址不在可信域名内。");
  const body = await fetch(url, { credentials: "include" });
  if (!body.ok) throw new Error(`字幕下载失败：HTTP ${body.status}`);
  const json = (await body.json()) as {
    body?: { from: number; to: number; content: string }[];
  };
  return {
    languages: subtitles.map(({ lan, lan_doc }) => ({ id: lan, name: lan_doc })),
    language: subtitle.lan,
    segments: (json.body || [])
      .filter((row) => row.content.trim())
      .map((row) => ({
        start: row.from,
        end: row.to,
        text: row.content.trim(),
      })),
  };
}

const trustedMediaUrl = (raw: string) => {
  const url = new URL(raw);
  return url.protocol === "https:" && /(^|\.)(bilivideo\.(com|cn)|bilibili\.com)$/.test(url.hostname);
};

export async function getMediaTracks(
  episode: Episode,
  kind: "audio" | "video",
): Promise<string[]> {
  const query = new URLSearchParams({ bvid: episode.bvid, cid: String(episode.cid), fnval: "16", qn: "64" });
  const data = await api<{
    dash?: Record<string, { baseUrl: string; backupUrl?: string[]; bandwidth: number; codecs?: string }[] | undefined>;
  }>(`https://api.bilibili.com/x/player/playurl?${query}`, "媒体信息请求失败");
  const selected = data.dash?.[kind]
    ?.filter((item) => trustedMediaUrl(item.baseUrl) && (kind === "audio" || !item.codecs || /^avc1|^av01/.test(item.codecs)))
    .toSorted((a, b) => a.bandwidth - b.bandwidth)[0];
  const urls = selected ? [...new Set([selected.baseUrl, ...(selected.backupUrl || [])].filter(trustedMediaUrl))] : [];
  if (!urls.length)
    throw new Error(`此视频没有可用的已授权${kind === "audio" ? "音轨" : "视频轨"}地址。`);
  return urls;
}
