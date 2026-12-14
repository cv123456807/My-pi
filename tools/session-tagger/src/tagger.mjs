/**
 * 编排层：一次「增量标签更新」的完整流程
 *
 *  读取会话 -> 取 active branch -> 切成轮 -> 只取游标之后的新轮
 *  -> head/tail 采样 -> 拼最小提示词 -> 调模型 -> 解析 JSON
 *  -> 加权合并 -> 落盘 state -> 重新生成可读日志
 *
 * 关键性质：
 *   幂等：同一份会话重复跑，标签不漂移（游标 + 确定性合并）
 *   增量：只把「新轮」送进模型，旧上下文永不重读（要点三）
 *   降级：模型失败自动本地兜底，游标照常推进，不会卡死
 */
import { readFile } from "node:fs/promises";
import { statePath } from "./config.mjs";
import { readSessionFile, activeBranch, conversationTurns, sampleRounds } from "./extract.mjs";
import { SYSTEM_PROMPT, REPAIR_PROMPT, buildUserPayload } from "./prompt.mjs";
import { callLLM, parseJsonLoose } from "./llm.mjs";
import { loadState, saveState, mergeTags, emptyState, appendTimeline } from "./store.mjs";
import { localTags } from "./fallback.mjs";
import { updateOutcome } from "./fast.mjs";
import { writeLog } from "./log.mjs";
import { leadClause } from "./stage.mjs";
import { withLock } from "./lock.mjs";
import { CONFIG, sessionIdOf } from "./config.mjs";

const branchHas = (branch, id) => branch.some((e) => e.id === id);
const cut = (s, n = 90) => String(s || "").replace(/\s+/g, " ").slice(0, n);

/** 把模型输出规整成 [{n,w}] */
function normalizeIncoming(parsed) {
  const list = Array.isArray(parsed?.tags) ? parsed.tags : [];
  const out = [];
  for (const t of list) {
    const name = typeof t === "string" ? t : t?.n ?? t?.name ?? t?.tag;
    const w = typeof t === "object" && t ? Number(t.w ?? t.weight ?? 0.6) : 0.6;
    if (name && String(name).trim()) out.push({ n: String(name).trim(), w: Number.isFinite(w) ? w : 0.6 });
  }
  return out.slice(0, 8);
}

/**
 * @param {{file:string, force?:boolean, reason?:string}} opts
 *   force: 忽略游标，从头重建（分支切换/手动重算时用）
 */
export async function updateSession({ file, force = false, reason = "manual" }) {
  const sid0 = sessionIdOf(file);
  // 先把「产出」行补齐（抽取式 0 token，不需要闸门也不需要模型）：
  // 这样即使下面的 LLM 被闸门挡住，时间线的「意图 ↔ 产出」也是成对的。
  if (reason !== "intent") {
    try {
      await updateOutcome({ file, force });
    } catch {
      /* 产出失败不影响标签 */
    }
  }
  // 实时更新拿不到锁就直接放弃（下一轮还会来）；手动/关闭触发则排队等一会儿
  const waitMs = reason === "turn" ? 0 : 5000;
  const r = await withLock(`${statePath(sid0)}.lock`, { waitMs }, () => runUpdate({ file, force, reason }));
  if (r && r.busy) return { ok: true, skipped: true, reason: "busy", sessionId: sid0 };
  return r;
}

async function runUpdate({ file, force = false, reason = "manual" }) {
  const text = await readFile(file, "utf8");
  const { header, entries } = readSessionFile(text);
  if (!entries.length) return { ok: false, skipped: true, reason: "empty-session" };

  const branch = activeBranch(entries);
  const turns = conversationTurns(branch);
  const sessionId = sessionIdOf(file);
  const leafId = branch[branch.length - 1]?.id || null;

  let state = await loadState(sessionId, file);

  // ---- 分支变化检测：游标失效则全量重建 ----
  let rebuild = !!force;
  if (!rebuild && state.cursor > turns.length) rebuild = true;
  if (!rebuild && state.leafId && leafId && !branchHas(branch, state.leafId)) rebuild = true;

  const realtime = reason === "turn";           // 每轮问答结束后的实时更新
  const MAXT = realtime
    ? (CONFIG.sampling.maxTurnsPerTurnUpdate || 3)
    : (CONFIG.sampling.maxTurnsPerUpdate || 8);
  const start = rebuild ? 0 : state.cursor;
  let newTurns = turns.length - start;

  // 尾巴生长：会话还在继续，当前最后一轮的助手回复变长了（工具调用后的正文）
  // 只重看这一轮，不重读历史（要点三的延伸）
  const lastLen = turns.length ? (turns[turns.length - 1].assistant || "").length : 0;
  let tailGrowth = false;
  if (!rebuild && newTurns === 0 && turns.length > 0 && lastLen - (state.lastAssistLen || 0) > 200) {
    tailGrowth = true;
    newTurns = 1;
  }
  const from = tailGrowth ? turns.length - 1 : start;

  if (newTurns <= 0) {
    return { ok: true, skipped: true, reason: "no-new-turns", sessionId, tags: state.tags, updates: state.updates };
  }

  const existing = rebuild ? [] : state.tags;
  const { excerpts, chars, covered, sampled } = sampleRounds(turns, from, { maxTurnsPerUpdate: MAXT });

  // 实时模式的两个「不花钱」闸门：
  //   a) 新内容太少 -> 攒着，等下一轮一起处理（游标不动）
  //   b) 新内容已被现有标签覆盖 -> 不调模型（本地判完直接返回）
  if (realtime && !rebuild) {
    const minChars = CONFIG.realtime?.minCharsToCall ?? 60;
    if (chars < minChars) {
      return { ok: true, skipped: true, reason: "deferred-tiny", sessionId, tags: state.tags, chars };
    }
    if (CONFIG.realtime?.coveredSkip !== false) {
      const probe = localTags(excerpts.flatMap((e) => [e.u, e.ah, e.at]), 6);
      const th = CONFIG.realtime?.coveredThreshold ?? 0.5;
      const known = new Map((state.tags || []).map((t) => [t.n, t.w]));
      const fresh = probe.filter((t) => !known.has(t.n) || (known.get(t.n) || 0) < th);
      if (!probe.length || fresh.length === 0) {
        return { ok: true, skipped: true, reason: "covered", sessionId, tags: state.tags, chars };
      }
    }
  }

  // ---- 最小提示词 ----
  const user = buildUserPayload({ existing, excerpts, totalNewRounds: newTurns, sampled });
  let llm = await callLLM({ system: SYSTEM_PROMPT, user });
  let parsed = llm.ok ? parseJsonLoose(llm.content) : null;

  // ---- 解析失败 -> 用更严格的提示词重试一次（比直接兜底准得多）----
  if (llm.ok && !parsed) {
    const bad = String(llm.content || "").slice(0, 100);
    const repair = await callLLM({ system: SYSTEM_PROMPT + REPAIR_PROMPT, user });
    const parsed2 = repair.ok ? parseJsonLoose(repair.content) : null;
    llm = {
      ...llm,
      ok: !!parsed2,
      content: repair.ok ? repair.content : llm.content,
      usage: {
        input: (llm.usage?.input || 0) + (repair.usage?.input || 0),
        output: (llm.usage?.output || 0) + (repair.usage?.output || 0),
      },
      cost: (llm.cost || 0) + (repair.cost || 0),
      error: parsed2 ? null : `invalid-json: ${bad}`,
    };
    parsed = parsed2;
  }

  // ---- 解析 + 兜底 ----
  let incoming = normalizeIncoming(parsed);
  const fallback = incoming.length === 0;
  if (fallback && CONFIG.fallback.enabled) {
    incoming = localTags(excerpts.flatMap((e) => [e.u, e.ah, e.at]), CONFIG.fallback.maxTags);
  }
  if (!incoming.length) {
    return { ok: false, skipped: true, reason: "no-tags", error: llm.error || "empty model output", sessionId };
  }

  // ---- 合并 + 落盘 ----
  const merged = mergeTags(existing, incoming);
  const now = new Date().toISOString();
  const firstUser = turns[0]?.user || "";

  // ---- 阶段：由快通道（用户输入）与产出通道（助手文本）推进，这里只读当前值 ----
  const summaryText = parsed?.summary ? String(parsed.summary).slice(0, 80) : state.summary;
  const briefText = parsed?.brief ? String(parsed.brief).slice(0, 80) : state.brief || "";
  const stage = state.stage || "";
  const stageChanged = false;

  // ---- 时间线：只写 [待确认] 标记（产出由 updateOutcome 逐轮抽取，不走模型）----
  const tlEntries = [];
  const turnAt = turns[turns.length - 1]?.ts || now;
  const UNCONFIRMED = /未完成|未解决|没解决|失败|还是报错|仍报错|卡在|放弃|未验证|未测试/;
  if (CONFIG.stage?.flagOnRework !== false && state.now && UNCONFIRMED.test(summaryText || "")) {
    tlEntries.push({ at: turnAt, kind: "flag", text: `意图「${cut(state.now, 30)}」可能未达成：${cut(summaryText, 40)}`, stage, turn: turns.length - 1, src: "model" });
  }
  const baseTimeline = rebuild
    ? (state.timeline || []).filter((e) => e.kind !== "flag" && (e.turn === null || e.turn < turns.length))
    : state.timeline || [];
  const timeline = appendTimeline({ timeline: baseTimeline }, tlEntries);

  // ---- 标题：只有当标题还没被 tasktitle/手填接管时才用 brief 升级（否则会盖掉任务卡标题）----
  const briefLead = leadClause(briefText);
  let title = state.title || "";
  let titleSource = state.titleSource || (title ? "intent" : "");
  const canUpgrade = !titleSource || titleSource === "intent";
  if (briefLead && canUpgrade && (!title || titleSource === "intent")) {
    title = briefLead;
    titleSource = "brief";
  }

  state = {
    ...emptyState(sessionId, file),
    ...state,
    sessionId,
    file,
    title,
    titleSource,
    cursor: turns.length,
    leafId,
    lastAssistLen: lastLen,
    stage,
    stageAt: stageChanged ? now : state.stageAt || null,
    tags: merged.tags,
    summary: summaryText || "",
    brief: briefText,
    timeline,
    updates: (state.updates || 0) + 1,
    updatedAt: now,
    slowUpdatedAt: now,
    history: [
      ...(state.history || []),
      {
        at: now,
        reason: tailGrowth ? `${reason}:tail` : reason,
        rebuild,
        newTurns,
        covered,
        sampled,
        chars,
        added: merged.added,
        boosted: merged.boosted,
        dropped: merged.dropped,
        tagsAfter: merged.tags.map((t) => t.n),
        stageFrom: state.stage || "",
        stageTo: stage,
        stageAction: stage === (state.stage || "") ? "hold" : "advance",
        summary: summaryText,
        brief: briefText,
        model: llm.model || CONFIG.model.id,
        tokensIn: llm.usage?.input || 0,
        tokensOut: llm.usage?.output || 0,
        cost: llm.cost || 0,
        fallback,
        error: fallback ? llm.error || "invalid-json" : null,
        sample: cut(excerpts[0]?.u, 60),
      },
    ].slice(-40),
    totals: {
      // 全量重建时用量归零：否则 --report 会把历史版本的消耗一层层叠上去
      turns: (rebuild ? 0 : state.totals?.turns || 0) + newTurns,
      chars: (rebuild ? 0 : state.totals?.chars || 0) + chars,
      tokensIn: (rebuild ? 0 : state.totals?.tokensIn || 0) + (llm.usage?.input || 0),
      tokensOut: (rebuild ? 0 : state.totals?.tokensOut || 0) + (llm.usage?.output || 0),
      cost: (rebuild ? 0 : state.totals?.cost || 0) + (llm.cost || 0),
      llmCalls: (rebuild ? 0 : state.totals?.llmCalls || 0) + (llm.ok ? 1 : 0),
      fallbacks: (rebuild ? 0 : state.totals?.fallbacks || 0) + (fallback ? 1 : 0),
    },
  };
  await saveState(state);
  await writeLog(state);

  return {
    ok: true,
    sessionId,
    rebuild,
    newTurns,
    sampled,
    chars,
    tags: state.tags,
    stage: state.stage,
    summary: state.summary,
    added: merged.added,
    fallback,
    usage: llm.usage,
    cost: llm.cost || 0,
    updates: state.updates,
  };
}
