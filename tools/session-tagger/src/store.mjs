/**
 * 存储与合并层：标签状态（JSON）+ 合并算法
 *
 * 合并算法（加权累计 + 衰减 + 上限截断）：
 *   w_new = clamp(prev_w * decay + incoming_w, 0, 1)      // decay 让标签跟随最近话题
 *   同名标签（大小写/全半角/标点归一后）视为同一个，累加权重
 *   weight < minWeight 的丢弃；按权重降序取前 max 个
 *   -> 幂等：同样的输入重复跑，结果稳定（便于重算与调试）
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { CONFIG, STATE_DIR, statePath } from "./config.mjs";

export function emptyState(sessionId, file) {
  return {
    version: 2,
    sessionId,
    file,
    title: "",
    titleSource: "",    // intent | brief | manual（brief 一出现就升级标题，避免早期意图一直当标题）
    // ---- 快通道（用户输入，0 token，秒级） ----
    stage: "",          // 当前阶段（探索/定位/实施/验证/收尾/返工）
    stageAt: null,
    now: "",            // 本轮意图（覆盖式，不进历史）
    nowAt: null,
    fastCursor: 0,      // 快通道已处理到第几轮（与慢通道 cursor 独立）
    fastUpdates: 0,
    resultCursor: 0,    // 产出通道已处理到第几轮（抽取式，0 token）
    // ---- 慢通道（助手输出，模型确认） ----
    cursor: 0,          // 慢通道已处理到第几轮（轮为单位的游标）
    leafId: null,       // 上次处理时的分支末端，用于侦测 fork/切换
    tags: [],           // [{n, w}]
    summary: "",        // 最近一轮结论（覆盖式）
    brief: "",          // 模块职责（缓慢变化）
    // ---- 追加式时间线（日志主输出） ----
    timeline: [],       // [{at,kind:'intent'|'result'|'flag',text,stage,turn,src}]
    updates: 0,
    createdAt: new Date().toISOString(),
    updatedAt: null,
    slowUpdatedAt: null, // 慢通道（模型）最后更新时间：标题缓存只认它
    totals: { turns: 0, chars: 0, tokensIn: 0, tokensOut: 0, cost: 0, llmCalls: 0, fallbacks: 0 },
  };
}

/** 时间线上限（超出丢最早的，保证日志文件不会无限增长） */
export const timelineMax = () => CONFIG.stage?.maxTimeline || 80;

/**
 * 追加时间线条目：相邻重复（同 kind + 同文本 + 同阶段）自动去重。
 * 纯函数，便于测试与全量重算。
 */
export function appendTimeline(state, entries) {
  const list = [...(state.timeline || [])];
  for (const e of entries || []) {
    if (!e || !e.text) continue;
    const text = String(e.text).trim();
    if (!text) continue;
    const last = list[list.length - 1];
    if (last && last.kind === e.kind && last.text === text && last.stage === (e.stage || "")) continue;
    list.push({
      at: e.at || new Date().toISOString(),
      kind: e.kind,
      text,
      stage: e.stage || "",
      turn: Number.isFinite(e.turn) ? e.turn : null,
      src: e.src || "",
    });
  }
  return list.slice(-timelineMax());
}

/**
 * 时间线按事件时间排序（稳定排序：同一时刻保持写入顺序）。
 * 必须排：意图由快通道逐轮写、产出由结论通道成批写，不排就会出现
 * 「意图1 意图2 意图3 产出1 产出2」这种错位。
 */
export function orderedTimeline(state) {
  return [...(state.timeline || [])].sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
}

/** 老状态（v1）迁移：把 history 里的摘要补成时间线，避免日志一片空白 */
export function migrateState(raw) {
  if (!raw || (raw.timeline && raw.timeline.length)) return raw;
  const tl = [];
  for (const h of raw.history || []) {
    if (h.summary) tl.push({ at: h.at, kind: "result", text: h.summary, stage: "", turn: null, src: "migrated" });
  }
  return { ...raw, timeline: tl.slice(-timelineMax()) };
}

export async function loadState(sessionId, file) {
  try {
    const raw = JSON.parse(await readFile(statePath(sessionId), "utf8"));
    const base = emptyState(sessionId, file);
    const merged = { ...base, ...migrateState(raw), totals: { ...base.totals, ...(raw.totals || {}) } };
    // 老状态没有 fastCursor：退化成 cursor，避免把全部历史意图重放一遍
    if (!Number.isFinite(raw.fastCursor)) merged.fastCursor = merged.cursor || 0;
    if (!Number.isFinite(raw.resultCursor)) merged.resultCursor = merged.cursor || 0;
    return merged;
  } catch {
    return emptyState(sessionId, file);
  }
}

export async function saveState(state) {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(statePath(state.sessionId), JSON.stringify(state, null, 1), "utf8");
  return state;
}

/** 归一化标签名：去空白、去首尾标点、全角转半角，并按语言智能截断 */
export function clampTag(name) {
  const max = CONFIG.tags.maxCharsPerTag;
  const s = String(name || "").trim();
  // ASCII 标识符（PowerShell / pptxgenjs / ADB）不硬切，放宽到 24 字符
  if (/^[\x20-\x7f]+$/.test(s)) return s.length <= 24 ? s : s.slice(0, 24).replace(/\s+\S*$/, "");
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  // 中英混排：宁可在空格处截断，也不要把词砍成两半
  const space = cut.lastIndexOf(" ");
  return space > max * 0.5 ? cut.slice(0, space).trim() : cut;
}

export function normalizeTag(name) {
  return clampTag(
    String(name || "")
      .replace(/[\u3000\s]+/g, " ")
      .replace(/^[\s"'`《》「」()（）\[\]·、,，.。:：;；!！?？-]+|[\s"'`《》「」()（）\[\]·、,，.。:：;；!！?？-]+$/g, "")
      .toLowerCase(),
  );
}

/**
 * 合并：existing + incoming -> 新标签列表
 * @param {Array<{n:string,w:number}>} existing
 * @param {Array<{n:string,w:number}>} incoming
 * @returns {{tags:Array<{n,w}>, added:string[], boosted:string[], dropped:string[]}}
 */
export function mergeTags(existing, incoming) {
  const cfg = CONFIG.tags;
  const map = new Map();

  const put = (n, w) => {
    const key = normalizeTag(n);
    if (!key) return;
    const prev = map.get(key);
    map.set(key, { n: prev ? prev.n : String(n).trim(), w: Math.min(1, (prev ? prev.w : 0) + w) });
  };

  for (const t of existing) {
    const key = normalizeTag(t.n);
    if (!key) continue;
    const decayed = (t.w || 0) * cfg.decay;
    if (decayed <= 0.001) continue;
    map.set(key, { n: t.n, w: decayed });
  }

  const added = [], boosted = [];
  for (const t of incoming) {
    const key = normalizeTag(t.n);
    if (!key) continue;
    const w = Math.max(0, Math.min(1, Number(t.w) || 0.5));
    if (map.has(key)) {
      map.get(key).w = Math.min(1, map.get(key).w + w);
      boosted.push(map.get(key).n);
    } else {
      map.set(key, { n: clampTag(String(t.n).trim()), w });
      added.push(map.get(key).n);
    }
  }

  const all = [...map.values()];
  const kept = all
    .filter((t) => t.w >= cfg.minWeight)
    .sort((a, b) => b.w - a.w || a.n.localeCompare(b.n))
    .slice(0, cfg.max);
  const dropped = all.filter((t) => !kept.includes(t)).map((t) => t.n);
  return { tags: kept.map((t) => ({ n: t.n, w: Number(t.w.toFixed(3)) })), added, boosted, dropped };
}

/** 对外稳定视图：给前端用，字段名短，按权重排序 */
export function publicTags(state) {
  return (state.tags || []).map((t) => ({ n: t.n, w: t.w }));
}
