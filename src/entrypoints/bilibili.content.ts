import { browser } from "wxt/browser";
import { BILIBILI_MATCHES } from "../lib/bilibili";

export default defineContentScript({
  matches: BILIBILI_MATCHES,
  main() {
    browser.runtime.onMessage.addListener((message) => {
      if (message?.type === "time") {
        const video = document.querySelector("video");
        return Promise.resolve({ time: Math.floor(video?.currentTime || 0) });
      }
      if (message?.type !== "seek") return;
      const video = document.querySelector("video");
      if (!video || !Number.isFinite(message.seconds)) return;
      video.currentTime = Math.max(
        0,
        Math.min(message.seconds, video.duration || message.seconds),
      );
      video.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  },
});
