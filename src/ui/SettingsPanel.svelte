<script lang="ts">
  import { browser } from "wxt/browser";
  import { icon } from "./icons";
  import type { Settings } from "../lib/types";

  type Group = "model" | "asr" | "storage" | "study";
  type Theme = "auto" | "light" | "dark";

  export let settings: Settings;
  export let group: Group = "model";
  export let settingsDirty = false;
  export let busy = false;
  export let theme: Theme = "auto";
  export let authorizedOrigins: string[] = [];
  export let mediaStats: {
    total: number;
    audio: number;
    video: number;
    clip: number;
    combined: number;
  };
  export let mediaEpisodeCount = 0;
  export let mediaAssetCount = 0;
  export let formatBytes: (bytes: number) => string;
  export let onApplyTheme: (next: Theme) => void;
  export let onSave: () => void;
  export let onTestModel: () => void;
  export let onTestAsr: () => void;
  export let onTestWebdav: () => void;
  export let onExportBackup: () => void;
  export let onImportBackup: (file?: File) => void;
  export let onClearMediaCache: () => void;
  export let onClearMessage: () => void;

  const modelPresets = [
    ["DeepSeek", "https://api.deepseek.com/v1", "deepseek-chat"],
    ["OpenAI", "https://api.openai.com/v1", "gpt-4o-mini"],
    ["硅基流动", "https://api.siliconflow.cn/v1", "Qwen/Qwen2.5-72B-Instruct"],
    ["通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"],
    ["Ollama 本地", "http://127.0.0.1:11434/v1", "qwen3:8b"],
  ] as const;

  const asrPresets = [
    ["Ollama (Qwen3-ASR)", "http://127.0.0.1:11434/api/chat", "qwen3-asr"],
    ["OpenAI Whisper", "https://api.openai.com/v1/audio/transcriptions", "whisper-1"],
    [
      "硅基流动 ASR",
      "https://api.siliconflow.cn/v1/audio/transcriptions",
      "FunAudioLLM/SenseVoiceSmall",
    ],
  ] as const;

  const navItems: readonly [Group, string][] = [
    ["model", "01 模型与生成"],
    ["asr", "02 语音转写"],
    ["storage", "03 同步与备份"],
    ["study", "04 外观与学习"],
  ];

  let reveal: Record<string, boolean> = {};

  function selectGroup(next: Group) {
    onClearMessage();
    group = next;
  }

  function applyPreset(target: "model" | "asr", url: string, model: string) {
    settings[target].url = url;
    settings[target].model = model;
  }
</script>

{#snippet presetBar(
  presets: readonly (readonly [string, string, string])[],
  target: "model" | "asr",
)}
  <div class="toolbar">
    <span class="hint">快速预设：</span>
    {#each presets as [name, url, model]}
      <button type="button" class="open-tab-chip" onclick={() => applyPreset(target, url, model)}>
        {name}
      </button>
    {/each}
  </div>
{/snippet}

<div class="settings-layout">
  <nav class="settings-nav" aria-label="设置分组">
    {#each navItems as [id, label]}
      <button class="nav-btn" class:active={group === id} onclick={() => selectGroup(id)}>
        {label}
      </button>
    {/each}
    <p class="hint" style="padding:0 12px">切换分组不会丢失未保存的修改。</p>
  </nav>

  <div class="settings-section">
    {#if group === "model"}
      <div>
        <h2>模型与生成</h2>
        <p class="hint">配置 OpenAI 兼容模型接口、模型能力和分段生成参数。</p>
      </div>
      <div class="panel fields">
        {@render presetBar(modelPresets, "model")}
        <label for="model-url">
          API 地址
          <input
            id="model-url"
            name="model-url"
            type="url"
            placeholder="https://…/v1/chat/completions"
            bind:value={settings.model.url}
          />
          <small class="hint">可填写 /v1 基础地址，请求时自动补全 /chat/completions。</small>
        </label>
        <label for="model-name">
          模型名称
          <input id="model-name" name="model-name" bind:value={settings.model.model} />
          <small class="hint">实际发送给 API 的模型 ID。</small>
        </label>
        <label for="model-mode">
          模型能力
          <select id="model-mode" name="model-mode" bind:value={settings.model.mode}>
            {#each [["text", "仅文本（只读文字稿）"], ["image", "图文多模态（文字稿 + 关键帧截图）"], ["video", "视频画面（文字稿 + 视频画面，不含音轨）"], ["omni", "音视频全模态（免字幕直接理解画面与声音）"]] as [v, l]}
              <option value={v}>{l}</option>
            {/each}
          </select>
        </label>
        <label for="model-key">
          API Key
          <div class="key-field">
            <input
              id="model-key"
              name="model-key"
              type={reveal.model ? "text" : "password"}
              bind:value={settings.model.key}
            />
            <button
              type="button"
              class="icon-btn"
              aria-label="显示或隐藏 API Key"
              onclick={() => (reveal.model = !reveal.model)}
            >
              {@html icon("eye", 14)}
            </button>
          </div>
          <small class="hint">仅保存在本机浏览器中，只在请求时发送给你配置的 API 服务。</small>
        </label>
        <label for="model-parallel">
          笔记分段并行数
          <select id="model-parallel" name="model-parallel" bind:value={settings.model.parallel}>
            {#each [[1, "1 段（顺序处理）"], [2, "2 段（推荐）"], [3, "3 段"], [4, "4 段"]] as [v, l]}
              <option value={v}>{l}</option>
            {/each}
          </select>
          <small class="hint">
            长文字稿按可用上下文动态分段并行处理（最多 4 段），然后整合汇总。
          </small>
        </label>
        <details class="nested-details">
          <summary style="cursor:pointer;font-weight:500">高级生成偏好</summary>
          <div class="fields" style="margin-top:12px">
            <label for="model-prompt">
              全局附加提示词（适用于所有笔记形式）
              <textarea
                id="model-prompt"
                name="model-prompt"
                rows="3"
                bind:value={settings.model.prompt}
                placeholder="留空则不追加；填写后将作为额外要求附在所有类型的笔记生成中"></textarea>
            </label>
            <label for="model-ctx">
              模型上下文 token 数
              <input
                id="model-ctx"
                name="model-ctx"
                type="number"
                min="4096"
                step="1024"
                bind:value={settings.model.contextTokens}
              />
            </label>
            <label for="model-temp">
              生成随机度（Temperature）
              <input
                id="model-temp"
                name="model-temp"
                type="number"
                min="0"
                max="2"
                step="0.1"
                bind:value={settings.model.temperature}
              />
              <small class="hint">控制输出发散程度（0–2），推荐 0.2–0.4。</small>
            </label>
          </div>
        </details>
        <div class="actions">
          <button class="secondary btn-sm" disabled={busy} onclick={onTestModel}>
            测试模型连接
          </button>
        </div>
      </div>
    {:else if group === "asr"}
      <div>
        <h2>语音转写</h2>
        <p class="hint">
          没有字幕时可提取音轨通过 VAD 分段转写，支持 Whisper、音频 Chat 与 Ollama 原生 ASR。
        </p>
      </div>
      <div class="panel fields">
        {@render presetBar(asrPresets, "asr")}
        <label for="asr-url">
          转写服务地址
          <input
            id="asr-url"
            name="asr-url"
            type="url"
            placeholder="https://…/v1/audio/transcriptions"
            bind:value={settings.asr.url}
          />
          <small class="hint">
            支持 /v1/audio/transcriptions、音频 /v1/chat/completions 和 Ollama /api/chat。
          </small>
        </label>
        <label for="asr-model">
          识别模型
          <input id="asr-model" name="asr-model" bind:value={settings.asr.model} />
          <small class="hint">例如 whisper-1 或 qwen3-asr。</small>
        </label>
        <label for="asr-glossary">
          专业词汇（{settings.asr.glossary.length}/200）
          <textarea
            id="asr-glossary"
            name="asr-glossary"
            rows="3"
            maxlength="200"
            bind:value={settings.asr.glossary}></textarea>
          <small class="hint">用英文逗号分隔课程专有名词或缩写，帮助模型更准确识别。</small>
        </label>
        <label for="asr-key">
          API Key
          <div class="key-field">
            <input
              id="asr-key"
              name="asr-key"
              type={reveal.asr ? "text" : "password"}
              bind:value={settings.asr.key}
            />
            <button
              type="button"
              class="icon-btn"
              aria-label="显示或隐藏 API Key"
              onclick={() => (reveal.asr = !reveal.asr)}
            >
              {@html icon("eye", 14)}
            </button>
          </div>
          <small class="hint">可选；仅发送给你配置的转写服务。</small>
        </label>
        <div class="actions">
          <button class="secondary btn-sm" disabled={busy} onclick={onTestAsr}>
            测试 ASR 音频请求
          </button>
        </div>
      </div>
    {:else if group === "storage"}
      <div>
        <h2>同步与备份</h2>
        <p class="hint">管理本机完整备份、WebDAV 云同步与媒体缓存。</p>
      </div>
      <div class="panel fields">
        <h3>本机完整备份</h3>
        <p class="hint" style="margin:0">
          导出包含笔记、闪卡、自测、对话与批注的
          JSON；导入时按更新时间合并较新记录，并在导入前保存恢复点。
        </p>
        <div class="toolbar">
          <button class="secondary btn-sm" disabled={busy} onclick={onExportBackup}>
            导出备份 (.json)
          </button>
          <label class="file btn-sm">
            导入备份
            <input
              id="settings-import"
              name="settings-import"
              type="file"
              accept=".json,application/json"
              onchange={(e) => onImportBackup(e.currentTarget.files?.[0])}
            />
          </label>
        </div>
      </div>
      <div class="panel fields">
        <h3>WebDAV 同步</h3>
        <label for="webdav-url">
          WebDAV 备份地址（可选）
          <input id="webdav-url" name="webdav-url" type="url" bind:value={settings.webdav.url} />
        </label>
        <label for="webdav-user">
          WebDAV 用户名（可选）
          <input id="webdav-user" name="webdav-user" bind:value={settings.webdav.username} />
        </label>
        <label for="webdav-pass">
          WebDAV 密码或应用专用密码（可选）
          <div class="key-field">
            <input
              id="webdav-pass"
              name="webdav-pass"
              type={reveal.webdav ? "text" : "password"}
              bind:value={settings.webdav.password}
            />
            <button
              type="button"
              class="icon-btn"
              aria-label="显示或隐藏密码"
              onclick={() => (reveal.webdav = !reveal.webdav)}
            >
              {@html icon("eye", 14)}
            </button>
          </div>
        </label>
        <label class="check" for="webdav-auto">
          <input
            id="webdav-auto"
            name="webdav-auto"
            type="checkbox"
            bind:checked={settings.webdav.auto}
          />
          变更后自动同步
        </label>
        <div class="actions">
          <button class="secondary btn-sm" disabled={busy} onclick={onTestWebdav}>
            测试 WebDAV 连接
          </button>
        </div>
      </div>
      <div class="panel fields">
        <h3>媒体缓存</h3>
        <strong>总计 {formatBytes(mediaStats.total)}</strong>
        <div class="toolbar hint">
          <span>采样画面 {formatBytes(mediaStats.video)}</span>
          <span>视频片段 {formatBytes(mediaStats.clip)}</span>
          <span>音画合成 {formatBytes(mediaStats.combined)}</span>
          <span>音轨 {formatBytes(mediaStats.audio)}</span>
        </div>
        <p class="hint" style="margin:0">
          已缓存 {mediaEpisodeCount} 个分集；不会影响文字稿、笔记与图片。
        </p>
        <div class="actions">
          <button
            class="secondary btn-sm"
            disabled={busy || !mediaAssetCount}
            onclick={onClearMediaCache}
          >
            清理全部媒体缓存
          </button>
        </div>
      </div>
      <details class="panel" style="margin:0">
        <summary style="cursor:pointer;font-weight:500">已授权域名与隐私</summary>
        <p class="hint" style="margin:8px 0 0">
          笔记和设置保存在本机；只有已授权的模型、ASR 与 WebDAV 服务会收到对应请求。
        </p>
        <div class="origin-list">
          {#each authorizedOrigins as origin}
            <code class="origin-chip">{origin}</code>
          {:else}
            <small class="hint">暂未授权第三方服务域名；保存或测试配置时将请求对应权限。</small>
          {/each}
        </div>
      </details>
    {:else}
      <div>
        <h2>外观与学习</h2>
        <p class="hint">自定义明暗主题、FSRS 间隔重复记忆参数与键盘快捷键。</p>
      </div>
      <div class="panel fields">
        <label for="theme-select">
          界面主题（切换立即生效）
          <select
            id="theme-select"
            name="theme-select"
            value={theme}
            onchange={(e) => onApplyTheme(e.currentTarget.value as Theme)}
          >
            {#each [["auto", "跟随系统"], ["light", "浅色模式"], ["dark", "深色模式"]] as [v, l]}
              <option value={v}>{l}</option>
            {/each}
          </select>
        </label>
      </div>
      <div class="panel fields">
        <h3>FSRS 记忆闪卡偏好</h3>
        <label for="study-retention">
          目标记忆保持率
          <select id="study-retention" name="study-retention" bind:value={settings.study.retention}>
            {#each [[0.85, "85%（轻松，复习间隔较长）"], [0.9, "90%（均衡推荐）"], [0.95, "95%（考前强化，复习更密）"]] as [v, l]}
              <option value={v}>{l}</option>
            {/each}
          </select>
        </label>
        <label for="study-limit">
          每日旧卡复习上限
          <select id="study-limit" name="study-limit" bind:value={settings.study.dailyLimit}>
            {#each [20, 50, 100, 200] as n}
              <option value={n}>{n} 张{n === 50 ? "（推荐）" : ""}</option>
            {/each}
          </select>
        </label>
        <label for="study-new-limit">
          每日新卡学习上限
          <select id="study-new-limit" name="study-new-limit" bind:value={settings.study.newLimit}>
            {#each [10, 20, 30, 50] as n}
              <option value={n}>{n} 张{n === 20 ? "（推荐）" : ""}</option>
            {/each}
          </select>
        </label>
        <label class="check" for="study-recall">
          <input
            id="study-recall"
            name="study-recall"
            type="checkbox"
            bind:checked={settings.study.activeRecall}
          />
          默认先写回忆要点再翻面
        </label>
      </div>
      <div class="panel fields">
        <h3>键盘快捷键</h3>
        <p class="hint" style="margin:0">
          工作区：<code>Alt+Shift+K</code> · 保存笔记：<code>Ctrl/Cmd+S</code> · 发送助教：<code>
            Ctrl/Cmd+Enter
          </code>
        </p>
        <p class="hint" style="margin:0">
          复习闪卡：<code>Space</code> 翻面 · <code>1–4</code> 评分 · <code>Ctrl/Cmd+Z</code> 撤销上一步
        </p>
        <div>
          <button
            class="ghost btn-sm"
            type="button"
            onclick={() => void browser.tabs.create({ url: "chrome://extensions/shortcuts" })}
          >
            更改浏览器全局快捷键 {@html icon("external", 13)}
          </button>
        </div>
      </div>
    {/if}

    <div class="settings-sticky">
      {#if settingsDirty}<span class="hint" style="margin-right:auto">有未保存的设置修改</span>{/if}
      <button class="primary" disabled={busy} onclick={onSave}>保存全部设置</button>
    </div>
  </div>
</div>
