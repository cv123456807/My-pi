/**
 * 配置与路径解析
 * 所有路径集中在这里，换目录只改这一个文件。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // tools/session-tagger
export const AGENT_DIR = join(homedir(), ".pi", "agent");
export const SESSIONS_DIR = join(AGENT_DIR, "sessions");

const raw = JSON.parse(readFileSync(join(ROOT_DIR, "config.json"), "utf8"));

/** 允许用环境变量覆盖存储目录，方便测试 */
export const STATE_DIR = process.env.PI_TAG_STATE_DIR || raw.paths?.stateDir || join(AGENT_DIR, "session-tags");

export const CONFIG = {
  model: raw.model,
  sampling: raw.sampling,
  tags: raw.tags,
  llm: raw.llm,
  fallback: raw.fallback,
  realtime: raw.realtime || {},
  stage: raw.stage || {},
  fast: raw.fast || {},
};

/** 会话文件 -> 会话 ID（用文件名里的 uuid，稳定且跨目录唯一） */
export function sessionIdOf(file) {
  const base = file.replace(/\\/g, "/").split("/").pop() || "";
  const m = base.match(/_([0-9a-f-]{20,})\.jsonl$/i);
  return m ? m[1] : base.replace(/\.jsonl$/i, "");
}

/** 标签库 JSON 路径 */
export const statePath = (sessionId) => join(STATE_DIR, `${sessionId}.json`);
/** 人类可读日志路径 */
export const logPath = (sessionId) => join(STATE_DIR, `${sessionId}.log.md`);
