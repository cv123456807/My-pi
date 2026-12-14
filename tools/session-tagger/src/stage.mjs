/**
 * 阶段判定 + 意图抽取（纯规则，0 token）
 *
 * 为什么不用 LLM：
 *   - 用户输入本身就是「意图」，不需要模型去理解它，只需要抽取 + 归类；
 *   - 规则是确定性的，同一句话永远判成同一个阶段（标题/阶段不会乱跳）；
 *   - 快通道每轮都跑，一旦用模型就变成「每句话都付费」。
 *
 * 分工：
 *   快通道（本模块）声明阶段 —— 领先信号，来自用户输入
 *   慢通道（tagger）确认/推进阶段 —— 只允许前进，不回退
 */

/** 主阶段顺序：允许单向推进 */
export const STAGES = ["探索", "定位", "实施", "验证", "收尾"];
/** 返工不属于线性顺序，可随时进入，也可从返工回到任一阶段 */
export const REWORK = "返工";

/**
 * 规则表：权重 = 该措辞对阶段的指向强度
 * 顺序不重要（全量打分取最大），但权重差要能反映出「报错 > 收尾 > 验证 > 实施 > 定位 > 探索」
 */
const RULES = [
  {
    stage: REWORK,
    w: 3.0,
    re: /报错|错误信息|失败|不生效|没生效|不起作用|还是不行|还是不对|又崩|崩溃|异常|不工作了|failed|error|not\s?working|broken|regression/i,
  },
  {
    stage: "收尾",
    w: 2.6,
    re: /谢谢|可以了|已完成|搞定了|收工|总结一下|没问题了|通过了|结束吧|就这样|commit|提交完成|\bdone\b/i,
  },
  {
    stage: "验证",
    w: 2.2,
    re: /验证|测试|自测|回归|跑一下|运行一下|试一下|检查一下|确认一下|看一下效果|lint|typecheck|单元测试|build|构建/i,
  },
  {
    stage: "实施",
    w: 2.0,
    re: /帮我改|改一下|改成|改掉|改完|要改|怎么改|如何改|实现|添加|新增|加上|加个|接入|重构|删除|移除|修复|替换|迁移|写一个|写个|写一下|帮我写|创建一个|调整成|\bfix\b|\badd\b|\bimplement\b|\brefactor\b|\bcreate\b|\breplace\b/i,
  },
  {
    stage: "定位",
    w: 1.8,
    re: /排查|定位|为什么|为啥|哪里|怎么查|找一下|搜一下|根因|原因|复现|日志|debug|\bgrep\b|\btrace\b|stack\s?trace/i,
  },
  {
    stage: "探索",
    w: 1.4,
    re: /是什么|什么是|介绍|了解|方案|对比|区别|选型|推荐|可行|能不能|思路|建议|原理|优缺点|该不该|要不要|what\s+is|how\s+does|compare|vs\b/i,
  },
];

/** 工具信号（权重低，只作为措辞不清时的补充证据） */
const TOOL_RULES = [
  { stage: "实施", w: 0.6, re: /^(write|edit|multiedit|apply_patch|notebookedit)$/i },
  { stage: "定位", w: 0.5, re: /^(read|grep|find|search|glob|ls)$/i },
  { stage: "验证", w: 0.5, re: /^(test|jest|pytest)$/i },
];
const WRITE_TOOLS = /^(write|edit|multiedit|apply_patch)$/i;
const READ_TOOLS = /^(read|grep|find|search|glob|ls)$/i;

const QUESTION = /[?？]\s*$|吗[?？]?\s*$|呢[?？]?\s*$/;

const countHits = (text, re) => {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  return (text.match(g) || []).length;
};

/**
 * 判定一句话属于哪个阶段。
 * @param {string} text 用户原话（或助手尾部文本）
 * @param {{prevStage?:string, toolNames?:string[], hasError?:boolean}} [opts]
 * @returns {{stage:string, scores:Record<string,number>, reason:string}}
 */
export function classifyStage(text, opts = {}) {
  const s = String(text || "");
  const scores = {};

  for (const r of RULES) {
    const hits = countHits(s, r.re);
    // 第一个命中给满权重，之后每次 +30%（有上限，避免长文本靠堆词取胜）
    if (hits > 0) scores[r.stage] = (scores[r.stage] || 0) + r.w * Math.min(2, 1 + (hits - 1) * 0.3);
  }

  // 疑问句里的报错词：在问原因时属于「定位」，不属于「返工」
  if (scores[REWORK] && QUESTION.test(s) && /为什么|为啥|怎么|如何|哪|是不是|什么原因|什么情况|是什么/.test(s)) {
    scores[REWORK] *= 0.5;
  }
  // 纯问句（没有实施/定位动词）才往「探索」偏
  if (QUESTION.test(s) && !scores["实施"] && !scores["定位"] && !scores[REWORK]) {
    scores["探索"] = (scores["探索"] || 0) + 0.6;
  }

  // 工具分布补充证据（快通道通常没有，慢通道有）
  const tools = Array.isArray(opts.toolNames) ? opts.toolNames : [];
  for (const t of tools) for (const r of TOOL_RULES) if (r.re.test(t)) scores[r.stage] = (scores[r.stage] || 0) + r.w;
  const writes = tools.filter((t) => WRITE_TOOLS.test(t)).length;
  const reads = tools.filter((t) => READ_TOOLS.test(t)).length;
  if (writes > reads) scores["实施"] = (scores["实施"] || 0) + 0.5;
  else if (reads > 0 && writes === 0) scores["定位"] = (scores["定位"] || 0) + 0.4;

  if (opts.hasError) scores[REWORK] = (scores[REWORK] || 0) + 3.0;

  // 取最高分；同分按「越靠后越具体」优先（返工 > 收尾 > 验证 > 实施 > 定位 > 探索）
  const order = [REWORK, ...STAGES.slice().reverse()];
  let best = "";
  let bestScore = 0;
  for (const st of order) {
    const v = scores[st] || 0;
    if (v > bestScore + 1e-9) {
      best = st;
      bestScore = v;
    }
  }

  if (!best || bestScore < 1.0) {
    return { stage: opts.prevStage || "探索", scores, reason: "weak-signal" };
  }
  return { stage: best, scores, reason: bestScore >= 3 ? "strong" : "match" };
}

const FILLER = /^(?:请|麻烦|帮我|帮忙|能不能|能否|可以|我想|我要|我需要|现在|接下来|然后|好的|好|嗯|那|再|顺便|另外|还有)[\s，,、:：]*/;
const CODE_BLOCK = /```[\s\S]*?```/g;

/**
 * 抽取式意图：直接截取用户原话的关键短语，不做生成式改写。
 * 抽取式的好处是检索/复盘时能对上原词（命中率高于模型改写）。
 */
/** 路径匹配：Windows 盘符路径 / Unix 绝对路径（路径不能当标题，但末段名可作补位） */
const PATH_WIN = /[A-Za-z]:[\\/][^\s，,。；;）)」”"']*/g;
const PATH_POSIX = /(?:^|\s)\/[\w.@-]+(?:\/[\w.@-]+)*/g;

export function extractIntent(text, limit = 40) {
  let s = String(text || "")
    .replace(CODE_BLOCK, " ")
    .replace(/https?:\/\/\S+/g, " ") // URL 不进意图（也不能进标题）
    // 路径 -> 只保留末两段： “D:/Desktop/springboot/src” -> “springboot/src”
    .replace(PATH_WIN, (p) => {
      const segs = p
        .replace(/\\/g, "/")
        .split("/")
        .filter((x) => x && !/^[A-Za-z]:$/.test(x))
        .slice(-2)
        .join("/");
      return " " + segs + " ";
    })
    .replace(PATH_POSIX, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([，,。；;：:）)])/g, "$1")
    .trim();
  s = s.replace(FILLER, "").replace(/\s+/g, " ").replace(/^[，,、:：;；.。\s]+/, "").trim();
  if (!s) return "";

  // 只取第一句
  const first = s.split(/[。！!？?\n]/)[0].trim() || s;
  let out = first;
  if (out.length > limit) {
    const cut = out.slice(0, limit);
    // 优先在最后一个分隔符处断，避免出现「…，只」这种半个短语
    const m = cut.match(/^[\s\S]*[，,、:：;；\s]/);
    out = (m && m[0].length >= limit * 0.6 ? m[0] : cut).replace(/[\s，,、:：;；.。]+$/, "").trim();
  }
  return out;
}

/** 归一化后的意图指纹：用于去重（同一句话不重复进时间线） */
export function intentKey(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，,。.、:：;；!！?？"'`()（）\[\]【】「」<>《》_\-·/\\|+*=#@]+/g, "")
    .slice(0, 32);
}

/** 是否属于「零信息」轮次（继续 / 好的 / 纯符号），这些不进时间线也不调模型 */
export function isTrivial(text, minChars = 8) {
  const s = String(text || "").replace(CODE_BLOCK, " ").replace(/\s+/g, "").trim();
  if (!s) return true;
  if (/^(继续|好的|好|嗯|哦|ok|okay|可以|行|对|是的|收到|谢谢|下一步|然后呢|还有呢|go|continue|next|y|n)$/i.test(s)) return true;
  return s.length < Math.max(2, minChars) && !/[a-z]{2,}/i.test(s);
}

/**
 * 阶段推进：只允许前进或进入返工，不回退。
 * 慢通道（有完整助手输出）用它来「确认 + 推进」，判定权始终在快通道。
 */
export function advanceStage(prev, observed) {
  if (!prev) return { stage: observed, action: "init" };
  if (observed === REWORK) return prev === REWORK ? { stage: prev, action: "hold" } : { stage: REWORK, action: "rework" };
  if (prev === REWORK) return { stage: observed, action: "resume" };
  const a = STAGES.indexOf(prev);
  const b = STAGES.indexOf(observed);
  if (b < 0 || a < 0) return { stage: prev, action: "hold" };
  if (b > a) return { stage: observed, action: "advance" };
  return { stage: prev, action: "hold" };
}

/** 从时间线还原阶段流转序列（去重相邻） */
export function stageFlow(timeline) {
  const flow = [];
  for (const e of timeline || []) {
    if (!e.stage) continue;
    if (flow[flow.length - 1] !== e.stage) flow.push(e.stage);
  }
  return flow;
}

/**
 * 标题截断：宁可多留几个字，也不在词中间切断。
 * 「蓝牙硬件故障诊断与PowerShell修」这种半截标题是硬切 16 字造成的，直接看不懂。
 *   1) 不超 max 原样返回；
 *   2) 在 max 之前找最后一个自然断点（空格 / 、，·：/ 的 前）；
 *   3) 断点找不到才硬切，但允许放到 hard（完整短语比短标题重要）。
 */
export function clipTitleSmart(s, max = 22, hard = 28) {
  const t = String(s || "").trim();
  if (t.length <= max) return t;
  const cuts = [];
  for (const m of t.matchAll(/[\s、，,·:：]/g)) cuts.push(m.index);
  for (const m of t.matchAll(/的/g)) if (m.index > 0) cuts.push(m.index);
  const floor = max * 0.45;
  // 优先在 max 以内的最后一个断点收尾；只能超过 max 时，取最近的那个（避免“、PR”这种半截）
  const within = cuts.filter((i) => i >= floor && i <= max);
  let at;
  if (within.length) at = Math.max(...within);
  else {
    const beyond = cuts.filter((i) => i > max && i <= hard);
    at = beyond.length ? Math.min(...beyond) : Math.min(hard, t.length);
  }
  return t.slice(0, at).replace(/[\s、，,·:：]+$/, "").trim();
}

/** 会话标题：取第一条意图（最稳定的用户视角），不每轮重算 */
export function titleFromIntent(intent, maxLen = 22) {
  const s = String(intent || "").trim();
  if (!s) return "";
  return clipTitleSmart(s, maxLen);
}

const TASK_STAGES = new Set(["定位", "实施", "验证", "收尾", REWORK]);

/**
 * 从时间线里选一条当标题（确定性，不调模型）：
 *   优先「有具体动作的阶段」，其次长度适中，路径/寒暖词降权，同分取最早。
 * 选最早而不是最新 —— 标题必须稳定，否则任务卡会每轮跳。
 */
export function pickTitleIntent(entries = []) {
  const list = (entries || []).filter((e) => e && e.text);
  if (!list.length) return "";
  const scored = list.map((e, i) => {
    const t = String(e.text);
    let sc = 0;
    if (TASK_STAGES.has(e.stage)) sc += 2;
    if (t.length >= 8 && t.length <= 24) sc += 1;
    if (t.length >= 12) sc += 0.5; // 同阶段下优先信息量大的
    if (/^[A-Za-z]:|^\//.test(t)) sc -= 2;
    if (/^(等下|等等|你看|你看下|是不|对，|嗯)\b/.test(t)) sc -= 1;
    if (/^(出问题|有问题|不行|不对|怎么回事|为什么感觉)/.test(t)) sc -= 0.6;
    return { e, sc, i };
  });
  scored.sort((a, b) => b.sc - a.sc || a.i - b.i);
  return scored[0].e.text;
}

const FILLER_LEAD = /^(好的|好|行|可以|当然|没问题|收到|明白|了解|嗯|OK)[，,。:：!\s]*/i;
const MD_LEAD = /^[\s>*#\-+\d.、)）]+/;
/** 「这一轮真的交付了东西」的句子特征：用来挑产出，而不是拿最后一句问答当产出 */
const RESULT_MARK = /已|完成|生成|改好|写好|创建|新建|修复|定位到|找到|通过|部署|提交|输出|保存|删除|更新|实测|验证|结论|因此|所以|原因是|位于|文件在|现在可|可以直|做好了/;

/**
 * 产出抽取：不做生成，直接从助手回复里取一句「实际交付了什么」。
 *
 * 为什么不用模型：
 *   一轮一条产出，如果每条都让模型写，成本就回来了；而助手的最后一句
 *   通常就是结论（"已生成 X / 定位到 Y / 改好了"），抽出来足够。
 *
 * @param {string} text 助手回复全文（只用到首尾，见调用方）
 * @param {number} limit 最大字数
 */
export function outcomeText(text, limit = 56) {
  const s = String(text || "")
    .replace(CODE_BLOCK, " ")
    .replace(MD_LEAD, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  const sentences = s
    .split(/(?<=[。！!？?；;])/)
    .map((x) => x.replace(MD_LEAD, "").trim())
    .filter((x) => x.length >= 4);
  // 从后往前找「带交付特征」的句子
  let pick = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    if (RESULT_MARK.test(sentences[i])) {
      pick = sentences[i];
      break;
    }
  }
  // 短回答即使没有交付词，一句直答就是产出；长回答里没交付词，往往是助手在反问/列举选项，
  // 那种情况不写产出——「意图没有对应产出」本身就是一条有效信息。
  if (!pick) {
    if (s.length <= 260 && sentences.length) pick = sentences[sentences.length - 1];
    else return "";
  }
  const out = pick.replace(FILLER_LEAD, "").replace(/^[，,、:：;；\s]+/, "").trim();
  if (!out) return "";
  if (out.length <= limit) return out.replace(/[。.，,\s]+$/, "");
  const cut = out.slice(0, limit);
  const m = cut.match(/^[\s\S]*[，,、:：;；\s]/);
  return ((m && m[0].length >= limit * 0.6 ? m[0] : cut).replace(/[\s，,、:：;；.。]+$/, "") + "…").trim();
}

/** brief 取主句：「负责 X，产出 Y」-> 「X」，直接当标题用 */
export function leadClause(brief, maxLen = 22) {
  let s = String(brief || "").trim().replace(/^(负责|从事|主要做|本会话负责)\s*/, "");
  s = (s.split(/[，,;；]|\s产出/)[0] || "").replace(/[。.\s]+$/, "").trim();
  if (!s) return "";
  return clipTitleSmart(s, maxLen);
}
