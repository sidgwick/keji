export type Mode = "text" | "image" | "video" | "omni";
export type NoteKind = "detailed" | "summary" | "steps" | "timeline" | "custom";
export type JobState =
  "queued" | "running" | "partial" | "done" | "failed" | "interrupted" | "cancelled";
export const isBusy = (state?: string) => state === "queued" || state === "running";
export const isFailed = (state?: string) =>
  state === "failed" || state === "partial" || state === "interrupted";
export type Segment = { start?: number; end?: number; text: string; review?: string };
export type Episode = {
  id: string;
  bvid: string;
  cid: number;
  page: number;
  title: string;
  courseTitle: string;
  duration: number;
  pages: { cid: number; page: number; title: string; duration: number }[];
  url: string;
};
export type Workspace = { id: string; episodeId: string; tabId?: number; createdAt: number };
export type Transcript = {
  id: string;
  episodeId: string;
  source: "platform" | "asr" | "paste" | "file" | "edited";
  language?: string;
  estimated?: boolean;
  segments: Segment[];
  revision: number;
  createdAt: number;
  updatedAt: number;
};
export type AnnoComment = { id: string; text: string; createdAt: number };
export type NoteAnnotation = {
  id: string;
  quote?: string;
  prefix?: string;
  suffix?: string;
  time?: number;
  resolved: boolean;
  createdAt: number;
  comments: AnnoComment[];
};
export type Note = {
  id: string;
  episodeId: string;
  kind: NoteKind;
  title: string;
  markdown: string;
  customPrompt?: string;
  mark?: "star" | "digest" | "mastered";
  sectionMarks?: Record<string, "ok" | "doubt">;
  note?: string;
  annotations?: NoteAnnotation[];
  transcriptId?: string;
  sourceRevision?: number;
  model?: string;
  state: JobState;
  revision: number;
  updatedAt: number;
  deleted?: boolean;
};
export type Job = {
  id: string;
  kind: "asr" | "note" | "quiz" | "cards" | "sync";
  episodeId?: string;
  noteId?: string;
  resultId?: string;
  state: JobState;
  stage: string;
  phase?: string;
  percent?: number;
  completed: number;
  total: number;
  inputRevision?: number;
  modelConfig?: Omit<ModelConfig, "key">;
  asrConfig?: Omit<AsrConfig, "key">;
  parts?: string[];
  mediaOnly?: boolean;
  append?: boolean;
  output?: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
};
export type ChatProviderId = "openai" | "ollama";
export type AsrProviderId = "whisper" | "openai" | "ollama";
export type ModelConfig = {
  url: string;
  provider: ChatProviderId;
  model: string;
  key: string;
  mode: Mode;
  temperature: number;
  parallel: number;
  contextTokens: number;
  prompt?: string;
};
export type AsrConfig = {
  url: string;
  provider: AsrProviderId;
  model: string;
  key: string;
  glossary: string;
};
export type WebdavConfig = { url: string; username: string; password: string; auto: boolean };
export type StudySettings = {
  retention: number;
  dailyLimit: number;
  newLimit: number;
  activeRecall: boolean;
  dailyNotify: boolean;
};
export type Settings = {
  model: ModelConfig;
  asr: AsrConfig;
  webdav: WebdavConfig;
  study: StudySettings;
};
export type MediaStats = {
  total: number;
  audio: number;
  video: number;
  clip: number;
  combined: number;
};
export type Question = {
  id: string;
  prompt: string;
  options: [string, string, string, string];
  answer: number;
  explanation: string;
  start?: number;
};
export type Quiz = {
  id: string;
  episodeId: string;
  questions: Question[];
  answers: Record<string, number>;
  firstAnswers?: Record<string, number>;
  updatedAt: number;
};
export type StudyCard = {
  id: string;
  episodeId: string;
  front: string;
  back: string;
  start?: number;
  dueAt: number;
  createdAt?: number;
  state: unknown;
  suspended?: boolean;
  sourceId?: string;
  deleted?: boolean;
};
export type Review = { id: string; cardId: string; at: number; rating: number };
export type ChatMessage = { role: "user" | "assistant"; text: string };
export type ChatThread = {
  id: string;
  episodeId: string;
  task: "ask" | "feynman";
  messages: ChatMessage[];
  updatedAt: number;
};
