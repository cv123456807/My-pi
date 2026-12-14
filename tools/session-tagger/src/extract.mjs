/**
 * 提取层：把 JSONL 变成「轮」并做 head/tail 采样
 *
 * 设计约束（用户要点二、三）：
 *   - 绝不把工具结果、思考过程带进提示词
 *   - 每轮只取 用户问题开头 + 助手回答开头和结尾
 *   - 增量更新只需要「上次游标之后的新轮」，不重读旧上下文
 */
import { CONFIG } from "./config.mjs";

/** 取 active branch：从最后一条沿 parentId 回溯（JSONL 是树） */
export function activeBranch(entries) {
  const map = new Map(entries.map((e) => [e.id, e]));
  let cur = entries[entries.length - 1];
  const chain = [];
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? map.get(cur.parentId) : null;
  }
  return chain.reverse();
}

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
};

/** 只要「人说的话」：user 提问 + assistant 的可见文本（丢 thinking / toolCall / toolResult） */
export function conversationTurns(branch) {
  const turns = [];
  let cur = null;
  for (const e of branch) {
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "user") {
      const t = textOf(m.content).trim();
      if (!t) continue;
      cur = { user: t, assistant: [], tools: [], ts: m.timestamp || e.timestamp };
      turns.push(cur);
    } else if (m.role === "assistant" && cur) {
      const t = textOf(m.content).trim();
      if (t) cur.assistant.push(t);
      // 工具名只做阶段判定的便宜信号，不进提示词（0 token）
      if (Array.isArray(m.content)) {
        for (const b of m.content) if (b && b.type === "toolCall" && b.name) cur.tools.push(String(b.name));
      }
    }
  }
  // 有问无答的尾巴也算一轮（会话可能在中途被关掉）
  for (const t of turns) t.assistant = t.assistant.join("\n").trim();
  return turns;
}

const norm = (s, n) => s.replace(/\s+/g, " ").trim().slice(0, n);
const tail = (s, n) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(-n);
};

/** 单轮采样：用户开头 + 助手开头 + 助手结尾 */
export function sampleTurn(turn) {
  const s = CONFIG.sampling;
  const a = turn.assistant;
  return {
    u: norm(turn.user, s.userChars),
    ah: a ? norm(a.slice(0, 400), s.assistantHeadChars) : "",
    at: a && a.length > s.assistantHeadChars + s.assistantTailChars ? tail(a, s.assistantTailChars) : "",
  };
}

/**
 * 从 rounds[start:] 里采样，最多 maxTurnsPerUpdate 轮，均匀抽（保持覆盖度而不是只看开头）
 * 返回 { excerpts: [{i,u,ah,at}], chars, covered }
 */
export function sampleRounds(turns, start, opts = {}) {
  const s = { ...CONFIG.sampling, ...opts };
  const slice = turns.slice(start);
  if (!slice.length) return { excerpts: [], chars: 0, covered: 0 };

  const limit = Math.max(1, s.maxTurnsPerUpdate);
  const picked = [];
  if (slice.length <= limit) {
    for (let i = 0; i < slice.length; i++) picked.push(i);
  } else {
    // 均匀 stride 采样：保证覆盖整个新增区间，而不是只看前几轮
    const stride = (slice.length - 1) / (limit - 1 || 1);
    for (let i = 0; i < limit; i++) picked.push(Math.round(i * stride));
    picked[picked.length - 1] = slice.length - 1; // 结尾必看
  }

  const excerpts = [];
  let chars = 0;
  for (const i of picked) {
    const s1 = sampleTurn(slice[i]);
    const cost = s1.u.length + s1.ah.length + s1.at.length;
    if (chars + cost > s.maxTotalChars && excerpts.length) break;
    chars += cost;
    excerpts.push({ i: start + i, ...s1 });
  }
  return { excerpts, chars, covered: slice.length, sampled: excerpts.length };
}

export function readSessionFile(text) {
  let header = null;
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // 半行写入中，跳过
    if (e.type === "session" && !header) { header = e; continue; }
    if (e.id) entries.push(e);
  }
  return { header, entries };
}
