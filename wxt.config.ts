import { defineConfig } from "wxt";

export default defineConfig({
  srcDir: "src",
  modules: ["@wxt-dev/module-svelte"],
  manifest: {
    name: "课记 KeJi Note",
    description: "为 Bilibili 视频课程整理笔记与字幕",
    version: "0.1.0",
    minimum_chrome_version: "116",
    permissions: [
      "storage",
      "tabs",
      "scripting",
      "sidePanel",
      "offscreen",
      "alarms",
      "notifications",
      "unlimitedStorage",
      "declarativeNetRequest",
    ],
    host_permissions: [
      "https://*.bilibili.com/*",
      "https://*.bilivideo.com/*",
      "https://*.bilivideo.cn/*",
      "https://*.hdslb.com/*",
    ],
    optional_host_permissions: ["http://*/*", "https://*/*"],
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
    },
    action: { default_title: "打开 KeJi Note" },
    commands: { _execute_action: { suggested_key: "Alt+Shift+K" } },
    side_panel: { default_path: "sidepanel.html" },
  },
});
