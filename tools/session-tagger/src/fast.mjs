/**
 * 快通道：用户提交一句话 → 立刻写「本轮意图 + 阶段」
 *
 * 为什么快通道存在：
 *   慢通道要等助手写完（几秒到几十秒）才能拿到结论，标签/概要因此滞后。
 *   但「用户想干什么」在用户按下回车那一刻就已经确定了 —— 这是领先信号。
 *
 * 成本：0 token。全部是确定性规则（stage.mjs），不调模型。
 * 代价：只写 now/stage/时间线[intent]，不写 tags/summary/brief（那些需要看结果）。
 *
 * 与慢通道的分工：
 *   fastCursor / cursor 两个游标各自独立，谁也不需要等谁。
 */
import { readFile } from "node:fs/promises";
import { CONFIG, sessionIdOf, statePath } from "./config.mjs";
import { readSessionFile, activeBranch, conversationTurns } from "./extract.mjs";
import { loadState, saveState, appendTimeline } from "./store.mjs";
import { classifyStage, extractIntent, isTrivial, intentKey, advanceStage, titleFromIntent, pickTitleIntent, outcomeText, REWORK } from "./stage.mjs";
import { writeLog } from "./log.mjs";
import { withLock } from "./lock.mjs";

/** 分支是否包含某个 entry id（判定 leaf 是否还在当前分支上） */
const branchHas = (branch, id) => branch.some((e) => e.id === id);

/**
 * @param {{file:string, force?:boolean}} opts
 * @returns {Promise<{ok:boolean, skipped?:boolean, reason?:string, stage?:string, now?:string}>}
 */
export async function updateIntent({ file, force = false }) {
  if (CONFIG.fast?.enabled === false) return { ok: true, skipped: true, reason: "fast-disabled" };
  const sessionId = sessionIdOf(file);

  // 慢通道可能正在写同一份状态：等一会儿（用户提交后 2s 内一般能拿到锁）
  const r = await withLock(`${statePath(sessionId)}.lock`, { waitMs: 2000 }, () => runUpdate({ file, force, sessionId }));
  if (r && r.busy) return { ok: true, skipped: true, reason: "busy", sessionId };
  return r;
}

async function runUpdate({ file, force, sessionId }) {
  const text = await readFile(file, "utf8");
  const { entries } = readSessionFile(text);
  if (!entries.length) return { ok: false, skipped: true, reason: "empty-session", sessionId };

  const branch = activeBranch(entries);
  const turns = conversationTurns(branch);
  const state = await loadState(sessionId, file);

  let start = force ? 0 : state.fastCursor || 0;
  // 分支回退（undo / 切分支）：游标越界就重建，不重放已删掉的轮
  if (start > turns.length) start = 0;
  if (!force && state.leafId && !branchHas(branch, state.leafId)) {
    // 慢通道记录的 leaf 已不在当前分支：只把快游标夹到安全位置，不动慢游标
    start = Math.min(start, turns.length);
  }

  if (start >= turns.length) {
    return { ok: true, skipped: true, reason: "no-new-turns", sessionId, stage: state.stage, now: state.now };
  }

  const slice = turns.slice(start);
  const minChars = CONFIG.fast?.minChars ?? 8;
  const limit = CONFIG.fast?.intentChars ?? 40;

  let stage = force ? "" : state.stage || "";
  let stageAt = force ? null : state.stageAt || null;
  let now = force ? "" : state.now || "";
  let nowAt = force ? null : state.nowAt || null;
  const out = [];
  const seen = new Set();

  for (let i = 0; i < slice.length; i++) {
    const turn = slice[i];
    const raw = String(turn.user || "");
    if (isTrivial(raw, minChars)) continue; // 零信息轮次：不进时间线（继续/好的/嗯）
    const intent = extractIntent(raw, limit);
    if (!intent) continue;
    const key = intentKey(intent);
    if (seen.has(key)) continue;
    seen.add(key);

    const at = turn.ts || new Date().toISOString();
    const { stage: observed } = classifyStage(raw, { prevStage: stage });
    const adv = advanceStage(stage, observed);
    if (adv.stage !== stage) {
      stage = adv.stage;
      stageAt = at;
    }
    now = intent;
    nowAt = at;
    out.push({ at, kind: "intent", text: intent, stage, turn: start + i, src: "rules" });
  }

  const timeline = force ? appendTimeline({ timeline: [] }, out) : appendTimeline(state, out);
  const title = force
    ? titleFromIntent(pickTitleIntent(out) || extractIntent(turns[0]?.user || "", limit)) || state.title || ""
    : !state.title && CONFIG.stage?.titleFromFirstIntent !== false
      ? titleFromIntent(pickTitleIntent(out) || extractIntent(turns[0]?.user || "", limit))
      : state.title || "";

  const next = {
    ...state,
    sessionId,
    file,
    title,
    titleSource: force || !state.title ? "intent" : state.titleSource || "intent",
    stage,
    stageAt,
    now,
    nowAt,
    fastCursor: turns.length,
    fastUpdates: (state.fastUpdates || 0) + 1,
    timeline,
    updatedAt: new Date().toISOString(),
    // 注意：不写 leafId / cursor / tags / summary / brief —— 那些属于慢通道
  };
  // 如果慢通道还没跑过，至少把阶段信息渲染出来（否则日志要等 20s 才有内容）
  if (!next.firstIntentAt && out.length) next.firstIntentAt = out[0].at;

  await saveState(next);
  await writeLog(next);

  return {
    ok: true,
    sessionId,
    stage,
    now,
    newIntents: out.length,
    scanned: slice.length,
    cost: 0,
  };
}

/* ==================== 产出通道：意图 ↔ 产出 逐轮配对 ==================== */

/**
 * 助手回复写完 → 给这一轮写一条 [产出] 行（抽取式，0 token）
 *
 * 为什么单独一条通道：
 *   模型一次调用只回一个 summary，所以早期实现里 N 条意图只配 1 条结果，
 *   时间线上下不对称、语义也含混。产出本来就在助手文本里，抽一句就够，
 *   根本不需要模型 —— 于是每轮意图都能配上一条产出。
 */
export async function updateOutcome({ file, force = false }) {
  if (CONFIG.stage?.enabled === false) return { ok: true, skipped: true, reason: "stage-disabled" };
  const sessionId = sessionIdOf(file);
  const r = await withLock(`${statePath(sessionId)}.lock`, { waitMs: 2000 }, () => runOutcome({ file, force, sessionId }));
  if (r && r.busy) return { ok: true, skipped: true, reason: "busy", sessionId };
  return r;
}

async function runOutcome({ file, force, sessionId }) {
  const text = await readFile(file, "utf8");
  const { entries } = readSessionFile(text);
  if (!entries.length) return { ok: false, skipped: true, reason: "empty-session", sessionId };

  const branch = activeBranch(entries);
  const turns = conversationTurns(branch);
  const state = await loadState(sessionId, file);

  let start = force ? 0 : state.resultCursor || 0;
  if (start > turns.length) start = 0;
  if (start >= turns.length) return { ok: true, skipped: true, reason: "no-new-turns", sessionId };

  // 上一轮的意图阶段：产出行沿用最近的阶段，读起来才对称
  const stageAt = (i) => {
    const tl = state.timeline || [];
    let st = "";
    for (const e of tl) if (e.kind === "intent" && (e.turn ?? -1) <= i) st = e.stage || st;
    return st;
  };

  let stage = state.stage || "";
  let stageAtIso = state.stageAt || null;
  const out = [];
  let done = start;
  for (let i = start; i < turns.length; i++) {
    const t = turns[i];
    const txt = outcomeText(t.assistant);
    if (!txt) break; // 这一轮还在生成：不推进游标，下一轮再补

    // 助手侧也能推进阶段（「改好了」「测试通过」），但返工/收尾只认用户侧声明：
    // 助手句尾的「可以了」「就这样」经常只是承接语气，直接采信会让阶段误跳到收尾。
    const observed = classifyStage(String(t.assistant || "").slice(-800), { prevStage: stage, toolNames: t.tools }).stage;
    const safe = observed === REWORK || observed === "收尾" ? stage : observed;
    const adv = advanceStage(stage, safe);
    if (adv.stage !== stage) {
      stage = adv.stage;
      stageAtIso = t.ts || new Date().toISOString();
    }

    out.push({ at: t.ts || new Date().toISOString(), kind: "result", text: txt, stage: stage || stageAt(i), turn: i, src: "extract" });
    done = i + 1;
  }
  if (!out.length) return { ok: true, skipped: true, reason: "no-assistant-text", sessionId };

  // force 只重建「产出」行，保留意图行（两者是一对，不能互相冲掉）
  const base = force ? (state.timeline || []).filter((e) => e.kind !== "result") : state.timeline || [];
  const timeline = appendTimeline({ timeline: base }, out);
  const next = { ...state, sessionId, file, stage, stageAt: stageAtIso, resultCursor: done, timeline, updatedAt: new Date().toISOString() };
  await saveState(next);
  await writeLog(next);

  return { ok: true, sessionId, newResults: out.length, scanned: turns.length - start, cost: 0 };
}
