import { normalizePrompt, readable } from "../asr";
import type { AudioBatch } from "../media";
import red from "../../assets/probe/red.png?inline";
import silent from "../../assets/probe/silent.mp4?inline";
import voiced from "../../assets/probe/voiced.mp4?inline";
import type { AsrConfig, AsrProviderId, ChatProviderId, Mode, ModelConfig } from "../types";
import { ollamaAsr, ollamaChat } from "./providers/ollama";
import { openaiAsr, openaiChat } from "./providers/openai";
import { whisperAsr } from "./providers/whisper";
import type {
  AsrProvider,
  AsrResult,
  ChatProvider,
  ChatRequest,
  ChatTurn,
  Content,
  FinishReason,
  MediaSupport,
  Part,
} from "./types";
import { CAPABILITY_HINT } from "./types";

export type { ChatTurn, Content, Part } from "./types";

const chatProviders: Record<ChatProviderId, ChatProvider> = {
  openai: openaiChat,
  ollama: ollamaChat,
};

const asrProviders: Record<AsrProviderId, AsrProvider> = {
  whisper: whisperAsr,
  openai: openaiAsr,
  ollama: ollamaAsr,
};

const modeParts = (mode: Mode): ("image" | "video")[] =>
  mode === "image" ? ["image"] : mode === "video" || mode === "omni" ? ["video"] : [];

const describeNetworkError = (error: unknown, signal: AbortSignal) => {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return new Error("模型服务响应超时，请检查地址是否可达或稍后重试。");
  if (name === "AbortError")
    return new Error(signal.aborted ? "请求已取消。" : "模型服务中断了连接，请重试。");
  if (error instanceof TypeError)
    return new Error("无法连接模型服务：请到设置检查 API 地址，并确认已授权该域名访问。");
  return error;
};

/** 协议自身允许的媒体输入。 */
export const mediaSupport = (provider: ChatProviderId): MediaSupport =>
  chatProviders[provider].media;

export const modeAllowed = (mode: Mode, media: MediaSupport) =>
  modeParts(mode).every((kind) => media[kind]);

const MISSING =
  /没有收到|没收到|未收到|没有视频|无视频|没有看到|看不到|无法看到|无法查看|无法访问|没有提供|未提供|没看到/;

const shot = (text: string, part: Part): Content => [{ type: "text", text }, part];

/** 逐项实测四档能力，每档只给可用或不可用，并给出建议档位。 */
export async function probeMedia(config: ModelConfig): Promise<string> {
  const support = mediaSupport(config.provider);
  const probes: [Mode, string, Content, RegExp][] = [
    ["text", "仅文本", "连接测试", /[\s\S]/],
    ["image", "图文多模态", shot("图里是什么颜色？", { type: "image", url: red }), /红|red/i],
    ["video", "视频画面", shot("画面里的数字？", { type: "video", url: silent, fps: 1 }), /42/],
    ["omni", "音视频全模态", shot("语音单词？", { type: "video", url: voiced, fps: 1 }), /melon/i],
  ];
  const out: string[] = [];
  let best = "";
  for (const [mode, label, content, expect] of probes) {
    if (!modeAllowed(mode, support)) out.push(`${label}：不可用（协议不支持）`);
    else
      try {
        const answer = await chat(config, "只回答一个词。", content, AbortSignal.timeout(20000));
        const pass = expect.test(answer);
        if (pass) best = label;
        out.push(
          `${label}：${pass ? "可用" : MISSING.test(answer) ? "不可用（模型读不到内容）" : "不可用（模型答非所问）"}`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        out.push(
          `${label}：${msg === CAPABILITY_HINT ? "不可用" : `不可用（探测失败：${msg.slice(0, 40)}）`}`,
        );
        if (msg === CAPABILITY_HINT) break;
      }
  }
  return `${out.join(" · ")}。${best ? `建议能力设为「${best}」` : "建议先修复文本连接"}。`;
}

export async function chat(
  config: ModelConfig,
  system: string,
  user: Content | ChatTurn[],
  signal: AbortSignal,
  onToken?: (text: string) => void,
): Promise<string> {
  if (!config.url || !config.model) throw new Error("请先配置生成模型地址和模型 ID。");
  const turns: ChatTurn[] =
    Array.isArray(user) && user.length > 0 && "role" in user[0]!
      ? (user as ChatTurn[])
      : [{ role: "user", content: user as Content }];
  const media = turns.flatMap((turn) => (Array.isArray(turn.content) ? turn.content : []));
  const support = mediaSupport(config.provider);
  for (const kind of ["image", "video"] as const)
    if (media.some((part) => part.type === kind) && !support[kind])
      throw new Error(CAPABILITY_HINT);
  const request: ChatRequest = { system, turns };
  const attempt = async () => {
    let text = "";
    let reason: FinishReason = "stop";
    try {
      for await (const event of chatProviders[config.provider].chat(request, config, signal)) {
        if (event.type === "finish") reason = event.reason;
        else {
          text = event.text;
          if (onToken && text.trim()) onToken(text.trim());
        }
      }
    } catch (error) {
      throw describeNetworkError(error, signal);
    }
    return { answer: text.trim(), reason };
  };
  let result = await attempt();
  if (!result.answer && !signal.aborted) result = await attempt();
  if (result.answer) return result.answer;
  throw new Error(
    result.reason === "length" ? "模型输出达到长度上限，未返回正文。" : "模型没有返回文本。",
  );
}

export async function transcribe(
  batch: AudioBatch,
  config: AsrConfig,
  signal: AbortSignal,
): Promise<AsrResult> {
  if (!config.url || !config.model) throw new Error("请先配置 ASR 服务地址和模型 ID。");
  const offset = batch.from ?? batch.start;
  const reply = await asrProviders[config.provider](
    {
      pcm: batch.pcm,
      prompt: normalizePrompt(config.glossary),
      maxTokens: Math.max(96, Math.min(1024, Math.ceil((batch.pcm.length / 16000) * 12))),
    },
    config,
    signal,
  ).catch((error: unknown) => {
    throw describeNetworkError(error, signal);
  });
  const cues = reply.words?.length
    ? readable(reply.words, offset)
    : reply.segments
        ?.map(({ start, end, text }) => ({
          start: offset + start,
          end: offset + end,
          text,
          review: "句级时间戳未完成字词对齐，需校对。",
        }))
        .filter((item) => item.text);
  return { text: reply.text, language: reply.language, cues: cues?.length ? cues : [] };
}
