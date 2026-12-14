/**
 * 持久化与数据适配层
 *
 * 边界：clusterer 不解析 pi 的 JSONL，也不依赖 tagger 的内部实现，
 * 只吃「会话 + 标签组」这种中立结构：
 *   { sid, file, title, tags:[{n,w}], cwd, lastAt }
 * 想换数据源（数据库、远端 API）只需替换 loadSessions()。
 */
import { readFile, writeFile, mkdir, stat, open } from "node:fs/promises";
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const AGENT_DIR = join(homedir(), ".pi", "agent");
export const TAG_STATE_DIR = process.env.PI_TAG_STATE_DIR || join(AGENT_DIR, "session-tags");
export const CLUSTER_DIR = process.env.PI_CLUSTER_DIR || join(AGENT_DIR, "session-clusters");
// 子会话索引（session-viewer 的会话图写入）。子会话只属于某个父会话，不参与历史分组。
export const GRAPH_INDEX = process.env.PI_GRAPH_DIR
  ? join(process.env.PI_GRAPH_DIR, "index.json")
  : join(AGENT_DIR, "session-graph", "index.json");
function childIds() {
  try { return JSON.parse(readFileSync(GRAPH_INDEX, "utf8")).children || {}; }
  catch { return {}; }
}

export const modelPath = () => join(CLUSTER_DIR, "model.json");
export const groupsPath = () => join(CLUSTER_DIR, "groups.json");
export const feedbackPath = () => join(CLUSTER_DIR, "feedback.jsonl");

const configFile = join(ROOT_DIR, "config.json");
export const CONFIG = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};

export async function loadModel() {
  try { return JSON.parse(await readFile(modelPath(), "utf8")); }
  catch { return null; }
}
export async function saveModel(model) {
  await mkdir(CLUSTER_DIR, { recursive: true });
  await writeFile(modelPath(), JSON.stringify(model, null, 1), "utf8");
  return model;
}
export async function loadGroups() {
  try { return JSON.parse(await readFile(groupsPath(), "utf8")); }
  catch { return null; }
}
export async function saveGroups(data) {
  await mkdir(CLUSTER_DIR, { recursive: true });
  await writeFile(groupsPath(), JSON.stringify(data, null, 1), "utf8");
  return data;
}

/** 只读会话文件的第一行（拿到 cwd），不读全文 */
async function firstLine(file) {
  let fh;
  try {
    fh = await open(file, "r");
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, 4096, 0);
    const line = buf.subarray(0, bytesRead).toString("utf8").split("\n")[0];
    return line;
  } catch { return ""; }
  finally { await fh?.close().catch(() => {}); }
}

/**
 * 读取所有已打标的会话
 * 数据来源：session-tagger 产出的 ~/.pi/agent/session-tags/*.json
 */
export async function loadSessions() {
  const out = [];
  let files = [];
  try { files = readdirSync(TAG_STATE_DIR).filter((f) => f.endsWith(".json")).map((f) => join(TAG_STATE_DIR, f)); }
  catch { return out; }
  const children = childIds();

  for (const p of files) {
    try {
      const state = JSON.parse(await readFile(p, "utf8"));
      if (!state.file || !(state.tags || []).length) continue;
      if (children[state.sessionId]) continue; // 子会话不进入历史分组
      let mtimeMs = Date.now();
      try { mtimeMs = (await stat(state.file)).mtimeMs; } catch { /* 文件可能已被删 */ }
      let cwd = "";
      try {
        const head = await firstLine(state.file);
        cwd = JSON.parse(head)?.cwd || "";
      } catch { /* 忽略 */ }
      out.push({
        sid: state.sessionId,
        file: state.file,
        title: state.title || "(未命名)",
        tags: state.tags,
        cwd,
        lastAt: new Date(mtimeMs).toISOString(),
        updates: state.updates || 0,
      });
    } catch { /* 跳过坏文件 */ }
  }
  return out.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
}

/** 读取用户反馈样本（未来由前端写入） */
export async function loadFeedback() {
  try {
    const txt = await readFile(feedbackPath(), "utf8");
    return txt.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
