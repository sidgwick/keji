import { cleanAsrText } from "../../asr";
import { wav } from "../../media";
import type { AsrProvider, AsrReply } from "../types";

type Reply = Partial<Omit<AsrReply, "text">> & { text?: string };

export const whisperAsr: AsrProvider = async (request, config, signal) => {
  const send = (param: string, vals: string[]) => {
    const form = new FormData();
    form.set("model", config.model);
    form.set("file", wav(request.pcm), "audio.wav");
    form.set("response_format", "verbose_json");
    vals.forEach((v) => form.append(param, v));
    if (request.prompt) form.set("prompt", request.prompt);
    return fetch(config.url, {
      method: "POST",
      body: form,
      signal,
      headers: config.key ? { Authorization: `Bearer ${config.key}` } : undefined,
    });
  };
  let response = await send("timestamp_granularities[]", ["segment", "word"]);
  if (!response.ok && [400, 422, 500].includes(response.status)) {
    response = await send("timestamp_granularities", ["segment", "word"]);
    if (!response.ok) response = await send("timestamp_granularities", ["segment"]);
  }
  if (!response.ok)
    throw new Error(
      `ASR 请求失败：HTTP ${response.status} ${String(await response.text()).slice(0, 300)}`,
    );
  const data = (await response.json()) as Reply;
  return {
    text: cleanAsrText(data.text || ""),
    language: data.language || "",
    words: data.words,
    segments: data.segments?.map((item) => ({ ...item, text: cleanAsrText(item.text) })),
  };
};
