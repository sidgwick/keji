import {
  BufferTarget,
  Conversion,
  CustomSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  VideoSampleSink,
  type StreamTargetChunk,
} from "mediabunny";
import { db, type Asset } from "./db";
import { getMediaTracks } from "./bilibili";
import { encodeBase64 } from "./encoding";
import type { Episode } from "./types";

const RATE = 16000;
const FRAME = 0.05;
export type AudioBatch = {
  start: number;
  end: number;
  from: number;
  index: number;
  total: number;
  padPrev: boolean;
  padNext: boolean;
  pcm: Float32Array;
};
export type SpeechReport = (phase: string, stage: string, percent?: number) => Promise<unknown>;

async function cacheAsset(
  id: string,
  episode: Episode,
  mediaType: NonNullable<Asset["mediaType"]>,
  blob: Blob,
): Promise<void> {
  await db.assets.put({
    id,
    episodeId: episode.id,
    mediaType,
    blob,
    mime: blob.type,
    digest: id,
  });
}

async function audioChannels(
  episode: Episode,
  report: SpeechReport,
): Promise<{ channels: Float32Array[]; duration: number }> {
  const id = `media:${episode.id}:audio`;
  const cached = await db.assets.get(id);
  let blob = cached?.blob;
  if (blob) await report("准备音轨", "正在读取本机缓存音轨…");
  else {
    await report("下载音轨", "正在获取 B 站音轨，无需播放视频");
    blob = new Blob([(await fetchMedia(await getMediaTracks(episode, "audio"))).bytes], { type: "audio/mp4" });
    await cacheAsset(id, episode, "audio", blob);
  }
  const size = (blob.size / 1024 / 1024).toFixed(1);
  await report("解码切分", `${cached ? "已读取本机缓存音轨" : "音轨已获取"}（${size} MB），正在解码切分`);
  const context = new AudioContext({ sampleRate: RATE });
  try {
    const buffer = await context.decodeAudioData(await blob.arrayBuffer());
    return {
      channels: Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index)),
      duration: buffer.duration,
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function fetchMedia(urls: string | string[], range = ""): Promise<{ bytes: Uint8Array<ArrayBuffer>; size: number; url: string }> {
  if (range && range !== "size") {
    const [, from = 0, to = 0] = range.split(/[=-]/).map(Number);
    if (to - from > 16_000_000) throw new Error("媒体分块超过 16 MB，已中止读取。");
  }
  const list = Array.isArray(urls) ? urls : [urls];
  for (const url of list) {
    const response = await fetch(url, { credentials: "omit", headers: range && range !== "size" ? { Range: range } : {} });
    if (response.status === 403 && url !== list.at(-1)) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok && response.status !== 206) throw new Error(`媒体下载失败：HTTP ${response.status}`);
    const total = response.headers.get("content-range")?.split("/")[1];
    const size = Number(total || response.headers.get("content-length") || 0);
    if (range === "size") return await response.body?.cancel(), { bytes: new Uint8Array(0), size, url };
    if (!range && size > 64_000_000) throw new Error("音轨超过 64 MB，已中止下载。");
    if (range && response.status !== 206) throw new Error("服务器忽略了 Range 请求，已中止读取以避免无界下载。");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!range && bytes.byteLength > 64_000_000) throw new Error("音轨超过 64 MB，已中止下载。");
    return { bytes, size: Number(total || bytes.length), url };
  }
  throw new Error("媒体下载失败：HTTP 403");
}

async function mediaSource(episode: Episode, kind: "audio" | "video"): Promise<CustomSource> {
  const { size, url } = await fetchMedia(await getMediaTracks(episode, kind), "size");
  if (!size) throw new Error("服务器没有返回媒体大小。");
  const blockSize = 2 * 1024 * 1024;
  const blocks = new Map<number, Uint8Array>();
  let queue: Promise<unknown> = Promise.resolve();
  const fetchBlock = async (index: number) => {
    const from = index * blockSize;
    const to = Math.min(size, from + blockSize);
    const { bytes } = await fetchMedia(url, `bytes=${from}-${to - 1}`);
    if (bytes.length < to - from) throw new Error("媒体读取不完整，请重试。");
    blocks.set(index, bytes);
    if (blocks.size > 32) blocks.delete(blocks.keys().next().value!);
    return bytes;
  };
  const block = (index: number) =>
    blocks.get(index) ?? (queue = queue.then(() => blocks.get(index) ?? fetchBlock(index)));
  return new CustomSource({
    getSize: () => size,
    read: async (start, end) => {
      const out = new Uint8Array(end - start);
      for (let pos = start; pos < end; ) {
        const index = Math.floor(pos / blockSize);
        const bytes = (await block(index)) as Uint8Array;
        const offset = pos - index * blockSize;
        const take = Math.min(bytes.length - offset, end - pos);
        out.set(bytes.subarray(offset, offset + take), pos - start);
        pos += take;
      }
      return out;
    },
  });
}

function meanSquare(channels: Float32Array[], from: number, to: number): number {
  const limit = Math.min(channels[0]?.length || 0, to);
  let total = 0;
  let count = 0;
  for (let index = from; index < limit; index += 4) {
    let mono = 0;
    channels.forEach((channel) => (mono += channel[index] || 0));
    mono /= channels.length;
    total += mono * mono;
    count += 1;
  }
  return count ? total / count : Infinity;
}

function splitPoint(channels: Float32Array[], rate: number, low: number, high: number): number {
  const span = Math.max(1, Math.floor(rate * 0.1));
  const start = Math.max(0, Math.floor(low * rate));
  const end = Math.min(channels[0]?.length || 0, Math.floor(high * rate));
  let quietest = low + (high - low) * 0.7;
  let energy = Infinity;
  for (let pos = start; pos <= end; pos += span) {
    const value = meanSquare(channels, pos, pos + span);
    if (value < energy) {
      energy = value;
      quietest = pos / rate;
    }
  }
  return Math.max(low, Math.min(high, quietest));
}

function speechWindows(
  channels: Float32Array[],
  rate: number,
  duration: number,
): { start: number; end: number; padPrev: boolean; padNext: boolean }[] {
  if (!Number.isFinite(duration) || duration <= 0 || !channels.length || !Number.isFinite(rate) || rate <= 0)
    return [];
  const length = Math.min(channels[0]?.length || 0, Math.ceil(duration * rate)) || channels[0]?.length || 0;
  if (length <= 0) return [{ start: 0, end: round(duration), padPrev: false, padNext: false }];
  const hop = Math.max(1, Math.floor(rate * FRAME));
  const frames = Math.max(1, Math.ceil(length / hop));
  const energy = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1)
    energy[frame] = Math.sqrt(meanSquare(channels, frame * hop, frame * hop + hop));
  const stride = Math.max(1, Math.floor(frames / 1e4));
  const sampled: number[] = [];
  for (let frame = 0; frame < frames; frame += stride) sampled.push(energy[frame]!);
  sampled.sort((left, right) => left - right);
  const floor = sampled[Math.floor((sampled.length - 1) * 0.1)] || 0;
  const peak = sampled[Math.floor((sampled.length - 1) * 0.85)] || 0;
  const regions: { start: number; end: number }[] = [];
  if (peak <= Math.max(0.002, floor * 2)) regions.push({ start: 0, end: duration });
  else {
    const threshold = Math.min(peak * 0.6, Math.max(Math.min(0.004, peak * 0.25), floor * 2, floor + (peak - floor) * 0.14));
    const flags = new Uint8Array(frames);
    for (let frame = 0; frame < frames; frame += 1) if (energy[frame]! >= threshold) flags[frame] = 1;
    for (let frame = 0; frame < frames; ) {
      if (flags[frame]) {
        frame += 1;
        continue;
      }
      const begin = frame;
      while (frame < frames && !flags[frame]) frame += 1;
      if (begin > 0 && frame < frames && frame - begin < 9) flags.fill(1, begin, frame);
    }
    for (let frame = 0; frame < frames; ) {
      if (!flags[frame]) {
        frame += 1;
        continue;
      }
      const begin = frame;
      while (frame < frames && flags[frame]) frame += 1;
      if (frame - begin < 5) continue;
      const start = Math.max(0, begin * FRAME - 0.2);
      const end = Math.min(duration, frame * FRAME + 0.2);
      const previous = regions.at(-1);
      if (previous && start <= previous.end + 0.01) previous.end = Math.max(previous.end, end);
      else regions.push({ start, end });
    }
    if (!regions.length) regions.push({ start: 0, end: duration });
  }
  const merged: { start: number; end: number }[] = [];
  for (const region of regions) {
    const previous = merged.at(-1);
    if (previous && region.start - previous.end <= 1.2 && region.end - previous.start <= 15)
      previous.end = Math.max(previous.end, region.end);
    else merged.push({ start: region.start, end: region.end });
  }
  const windows: { start: number; end: number; padPrev: boolean; padNext: boolean }[] = [];
  for (const region of merged) {
    let cursor = region.start;
    let first = true;
    while (region.end - cursor > 18) {
      const low = Math.min(region.end - 4, cursor + 10);
      const high = Math.min(region.end - 4, cursor + 18);
      const cut = high > low ? splitPoint(channels, rate, low, high) : Math.min(region.end, cursor + 18);
      const end = Math.max(cursor + 1, Math.min(region.end, cut));
      windows.push({ start: round(cursor), end: round(end), padPrev: !first, padNext: end < region.end - 0.05 });
      cursor = end;
      first = false;
    }
    if (region.end - cursor > 0.05)
      windows.push({ start: round(cursor), end: round(region.end), padPrev: !first, padNext: false });
  }
  return windows.length ? windows : [{ start: 0, end: round(duration), padPrev: false, padNext: false }];
}

function clip(channels: Float32Array[], rate: number, start: number, end: number): Float32Array {
  const from = Math.max(0, Math.floor(start * rate));
  const to = Math.min(channels[0]?.length || 0, Math.floor(end * rate));
  const output = new Float32Array(Math.max(0, to - from));
  for (let index = 0; index < output.length; index += 1) {
    let mono = 0;
    channels.forEach((channel) => (mono += channel[index + from] || 0));
    output[index] = mono / (channels.length || 1);
  }
  return output;
}

const round = (value: number) => Math.round(value * 100) / 100;

export async function speechBatches(
  episode: Episode,
  report: SpeechReport,
): Promise<AudioBatch[]> {
  const { channels, duration } = await audioChannels(episode, report);
  const windows = speechWindows(channels, RATE, duration);
  if (!windows.length) throw new Error("无法读取音轨时长。");
  await report(
    "语音识别中",
    windows.length > 1 ? `已完成 0 / ${windows.length} 个音频分段` : "已获取音轨，正在发送至语音识别服务…",
    windows.length > 1 ? 0 : undefined,
  );
  return windows.map((window, index) => {
    const begin = window.padPrev ? Math.max(0, window.start - 0.5) : window.start;
    const end = window.padNext ? Math.min(duration, window.end + 0.5) : window.end;
    return {
      ...window,
      index,
      total: windows.length,
      from: begin,
      pcm: clip(channels, RATE, begin, end),
    };
  });
}

export function wav(pcm: Float32Array): Blob {
  const bytes = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(bytes);
  const label = (offset: number, text: string) =>
    [...text].forEach((char, index) =>
      view.setUint8(offset + index, char.charCodeAt(0)),
    );
  label(0, "RIFF");
  view.setUint32(4, bytes.byteLength - 8, true);
  label(8, "WAVE");
  label(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  pcm.forEach((sample, index) =>
    view.setInt16(
      44 + index * 2,
      Math.round(Math.max(-1, Math.min(1, sample)) * 32767),
      true,
    ),
  );
  return new Blob([bytes], { type: "audio/wav" });
}

export async function dataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return `data:${blob.type};base64,${encodeBase64(bytes)}`;
}

export async function keyframes(
  episode: Episode,
  timestamps: number[],
): Promise<string[]> {
  const cached = await Promise.all(timestamps.map((time) => db.assets.get(`media:${episode.id}:video:${Math.round(time * 1000)}`)));
  if (cached.every((item) => item)) return Promise.all(cached.map((item) => dataUrl(item!.blob)));
  const input = new Input({ formats: [MP4], source: await mediaSource(episode, "video") });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("视频轨中没有可读取的画面轨道。");
    if (!(await track.canDecode()))
      throw new Error(`浏览器无法解码视频轨（${track.codec}）。`);
    const sink = new VideoSampleSink(track);
    const images: string[] = [];
    for (const [index, time] of timestamps.entries()) {
      const id = `media:${episode.id}:video:${Math.round(time * 1000)}`;
      if (cached[index]) {
        images.push(await dataUrl(cached[index]!.blob));
        continue;
      }
      const sample = await sink.getSample(time);
      if (!sample) continue;
      try {
        const width = Math.min(640, sample.displayWidth);
        const canvas = new OffscreenCanvas(
          width,
          Math.round((width * sample.displayHeight) / sample.displayWidth),
        );
        sample.draw(
          canvas.getContext("2d")!,
          0,
          0,
          canvas.width,
          canvas.height,
        );
        const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
        await cacheAsset(id, episode, "video", blob);
        images.push(await dataUrl(blob));
      } finally {
        sample.close();
      }
    }
    return images;
  } finally {
    input.dispose();
  }
}

async function convertMedia(
  episode: Episode,
  kinds: ("audio" | "video")[],
  trim: { start: number; end: number } | undefined,
  target: BufferTarget | StreamTarget,
  limit: number,
): Promise<Blob | undefined> {
  const inputs: Input[] = [];
  const output = new Output({
    format: new Mp4OutputFormat(target instanceof StreamTarget ? { fastStart: false } : {}),
    target,
  });
  try {
    for (const kind of kinds)
      inputs.push(new Input({ formats: [MP4], source: await mediaSource(episode, kind) }));
    const conversions = await Promise.all(inputs.map((input, index) =>
      Conversion.init({
        input,
        output,
        composable: true,
        ...(kinds[index] === "video" ? { audio: { discard: true } } : { video: { discard: true } }),
        ...(trim ? { trim } : {}),
      }),
    ));
    if (conversions.some((item) => !item.isValid))
      throw new Error("媒体不能转换为 MP4。");
    await output.start();
    if (trim) {
      for (let until = 1; ; until += 1) {
        await Promise.all(conversions.map((item) => item.execute({ until })));
        if (conversions.every((item) => item.state === "done")) break;
      }
    } else await Promise.all(conversions.map((item) => item.execute()));
    await output.finalize();
    if (!(target instanceof BufferTarget)) return;
    const buffer = target.buffer;
    if (!buffer) throw new Error("媒体转换没有输出。");
    if (buffer.byteLength > limit)
      throw new Error(`媒体超过 ${Math.round(limit / 1e6)} MB，请缩短范围或降低画质。`);
    return new Blob([buffer], { type: kinds.includes("video") ? "video/mp4" : "audio/mp4" });  } finally {
    inputs.forEach((input) => input.dispose());
  }
}

export async function mediaClip(
  episode: Episode,
  start: number,
  end: number,
  includeAudio: boolean,
): Promise<string> {
  const mediaType = includeAudio ? "combined" : "clip";
  const range = `${Math.round(start * 1000)}-${Math.round(end * 1000)}`;
  const id = `media:${episode.id}:${mediaType}:${range}`;
  const cached = await db.assets.get(id);
  if (cached) return dataUrl(cached.blob);
  const blob = (await convertMedia(episode, includeAudio ? ["video", "audio"] : ["video"], { start, end }, new BufferTarget(), 30_000_000))!;
  await cacheAsset(id, episode, mediaType, blob);
  return dataUrl(blob);
}

export function mediaFile(
  episode: Episode,
  kind: "audio" | "video" | "combined",
  writable?: WritableStream<StreamTargetChunk>,
): Promise<Blob | undefined> {
  return convertMedia(
    episode,
    kind === "combined" ? ["video", "audio"] : [kind],
    undefined,
    writable ? new StreamTarget(writable) : new BufferTarget(),
    400_000_000,
  );
}
