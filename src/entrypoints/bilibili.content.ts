import { browser } from "wxt/browser";
import { BILIBILI_MATCHES } from "../lib/bilibili";

export default defineContentScript({
  matches: BILIBILI_MATCHES,
  main() {
    const w = window as unknown as { __kejiBiliBound?: boolean };
    if (w.__kejiBiliBound) return;
    w.__kejiBiliBound = true;
    browser.runtime.onMessage.addListener((message) => {
      const video = document.querySelector("video");
      if (message?.type === "time")
        return Promise.resolve({ time: Math.floor(video?.currentTime || 0) });
      if (message?.type === "pause") {
        video?.pause();
        return Promise.resolve(true);
      }
      if (message?.type === "capture") {
        const time = Math.floor(video?.currentTime || 0);
        if (!video?.videoWidth) return Promise.resolve({ time, cors: true });
        try {
          const w = Math.min(720, video.videoWidth);
          const c = document.createElement("canvas");
          c.width = w;
          c.height = Math.round((w * video.videoHeight) / video.videoWidth);
          c.getContext("2d")?.drawImage(video, 0, 0, c.width, c.height);
          return Promise.resolve({ time, dataUrl: c.toDataURL("image/jpeg", 0.82) });
        } catch {
          return Promise.resolve({ time, cors: true });
        }
      }
      if (message?.type !== "seek" || !video || !Number.isFinite(message.seconds)) return;
      video.currentTime = Math.max(0, Math.min(message.seconds, video.duration || message.seconds));
      video.scrollIntoView({ block: "center", behavior: "smooth" });
      if (video.paused) void video.play().catch(() => {});
      return Promise.resolve(true);
    });
  },
});
