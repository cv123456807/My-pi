/**
 * 聚类层：时间序贪心 + 大组质心匹配（O(n·k)，不是 O(n²)）
 *
 * 与你描述的一致：
 *   按时间顺序处理会话 -> 与大组标签匹配 -> 分数 >= a 就加入，否则新建大组
 *   两种匹配策略：
 *     first : 按大组创建顺序，碰到第一个 >= a 就停（你原话的策略，更快更可解释）
 *     best  : 取分数最高的大组（默认，边界情况更准）
 *
 * 为什么不是 KMeans / 层次聚类：
 *   1) 会话是流式到来的，K 未知，需要「新组自动产生」；
 *   2) 会话按时间有强先验（同一时期的话题往往相关），贪心能利用它；
 *   3) 结果可解释：每个会话入组都能给出分数，日志可审计。
 */
import { toVector, aggregateTags, phi } from "./features.mjs";
import { score } from "./scorer.mjs";
import { buildTaxonomy, canonicalTags } from "./taxonomy.mjs";

const labelOf = (tags, max = 3) =>
  tags.slice(0, max).map((t) => t.n).join(" · ") || "未命名分组";

/** 用聚合标签造一个「质心向量」，让 score() 可以复用 */
function centroidVector(tags, lastAt, cwd) {
  const vec = new Map();
  let top = null;
  for (const t of tags) {
    const w = Math.sqrt(Math.max(0, t.w));
    vec.set(t.n, w);
    if (!top || w > top.w) top = { n: t.n, w };
  }
  return { vec, top, cwd: cwd || "", at: Date.parse(lastAt || 0) || 0 };
}

/**
 * @param {Array} sessions [{sid, file, title, tags, cwd, lastAt}]
 * @param {{model:object, mode?:'first'|'best', cfg:object}} opts
 */
export function buildGroups(sessions, { model, mode = "best", cfg, taxonomy }) {
  const vectorsCfg = cfg?.vectors;
  const tax = taxonomy || buildTaxonomy(sessions, cfg?.taxonomy);
  const groupTagMax = cfg?.cluster?.groupTagMax ?? 6;
  const labelMax = cfg?.cluster?.groupLabelMax ?? 3;
  const a = model.threshold ?? 0.55;

  const sorted = [...sessions].sort((x, y) => Date.parse(x.lastAt || 0) - Date.parse(y.lastAt || 0));
  const groups = [];
  const trace = [];
  const untagged = [];

  const refresh = (g) => {
    // 展示用标签走语义归一（蓝牙适配器掉线 + 蓝牙连接选项消失 -> 蓝牙）
    const raw = g.members.flatMap((m) => m.tags || []);
    g.tags = canonicalTags(raw.length ? raw : aggregateTags(g.vecs), tax.tagToCluster, { max: groupTagMax });
    const cwds = [...new Set(g.members.map((m) => m.cwd).filter(Boolean))];
    g.cwd = cwds.length === 1 ? cwds[0] : "";
    g.centroid = centroidVector(g.tags, g.lastAt, g.cwd);
    g.label = labelOf(g.tags, labelMax);
  };

  for (const s of sorted) {
    const v = toVector(s, vectorsCfg, tax);
    if (!v.vec.size) { untagged.push(s); trace.push({ sid: s.sid, group: "ungrouped", score: null, reason: "no-tags" }); continue; }

    let best = null;
    for (const g of groups) {
      // 组相似度 = 与组内成员的最大相似度（single-link），比只看质心宽容：
      // 质心会被组内无关标签稀释，导致「越大的组越难吸纳新成员」
      let gs = 0;
      for (const mv of g.vecs) {
        const sc = score(v, mv, model);
        if (sc > gs) gs = sc;
        if (mode === "first" && gs >= a) break; // 碰到 >= a 就停
      }
      if (!best || gs > best.sc) best = { g, sc: gs };
      if (mode === "first" && gs >= a) break;
    }

    if (best && best.sc >= a) {
      best.g.members.push(s);
      best.g.vecs.push(v);
      best.g.lastAt = s.lastAt;
      refresh(best.g);
      trace.push({ sid: s.sid, group: best.g.id, score: Number(best.sc.toFixed(3)), reason: "join" });
    } else {
      const g = {
        id: `g${groups.length + 1}`,
        members: [s],
        vecs: [v],
        firstAt: s.lastAt,
        lastAt: s.lastAt,
        cwd: s.cwd || "",
      };
      refresh(g);
      groups.push(g);
      trace.push({ sid: s.sid, group: g.id, score: best ? Number(best.sc.toFixed(3)) : 0, reason: "new" });
    }
  }

  if (untagged.length) {
    const g = {
      id: "ungrouped",
      members: untagged,
      vecs: [],
      tags: [],
      label: "未分类（无标签）",
      firstAt: untagged[0].lastAt,
      lastAt: untagged[untagged.length - 1].lastAt,
      cwd: "",
      centroid: centroidVector([], null, ""),
      untagged: true,
    };
    groups.push(g);
  }

  // 按组内最新会话时间倒序（新话题优先展示）
  groups.sort((x, y) => Date.parse(y.lastAt || 0) - Date.parse(x.lastAt || 0));
  return { groups, trace, threshold: a, mode, taxonomy: { tagCount: tax.tagCount, clusters: tax.clusters, idfRange: [Math.min(...tax.idf.values()), Math.max(...tax.idf.values())].map((x) => Number(x.toFixed(2))) } };
}

/** 双特征相似度矩阵（仅用于评估/调试，O(n²) 但纯本地，无 token 成本） */export function similarityMatrix(vectorList, model) {
  const n = vectorList.length;
  const m = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    m[i][i] = 1;
    for (let j = i + 1; j < n; j++) {
      const s = score(vectorList[i], vectorList[j], model);
      m[i][j] = m[j][i] = Number(s.toFixed(3));
    }
  }
  return m;
}

export { phi };

/**
 * 用聚类目标函数选 a（比 pair-F1 更贴近真实需求：分组本身好不好）
 *
 * objective = 平均组内相似度 - 平均组间相似度 - λ·(组数/会话数)
 *   前两项 = 轮廓系数的简化版（越大越好）
 *   第三项 = 抑制碎片化（否则模型会倾向每个会话单独一组，组内相似度恒为 1）
 */
export function pickThresholdByClustering(sessions, model, cfg, { range = [0.3, 0.9], step = 0.05, lambda = 0.2, beta = 0.6, mode = "best", minCoverage = 0.5 } = {}) {
  const tax = buildTaxonomy(sessions, cfg?.taxonomy);
  const vecs = sessions.map((s) => toVector(s, cfg?.vectors, tax));
  const scoredPairs = new Map();
  const pairScore = (i, j) => {
    const k = i < j ? `${i}:${j}` : `${j}:${i}`;
    let v = scoredPairs.get(k);
    if (v === undefined) { v = score(vecs[i], vecs[j], model); scoredPairs.set(k, v); }
    return v;
  };

  const curve = [];
  let best = null;
  for (let a = range[0]; a <= range[1] + 1e-9; a += step) {
    const m = { ...model, threshold: Number(a.toFixed(2)) };
    const { groups } = buildGroups(sessions, { model: m, mode, cfg, taxonomy: tax });
    const idx = new Map(sessions.map((s, i) => [s.sid, i]));

    let intraSum = 0, intraN = 0;
    for (const g of groups) {
      if (g.members.length < 2) continue;
      for (let i = 0; i < g.members.length; i++) {
        for (let j = i + 1; j < g.members.length; j++) {
          intraSum += pairScore(idx.get(g.members[i].sid), idx.get(g.members[j].sid));
          intraN++;
        }
      }
    }
    // 组间：每个会话与其他组所有会话的相似度均值（采样上限 4000 对，保持秒级）
    let interSum = 0, interN = 0;
    for (let g = 0; g < groups.length && interN < 4000; g++) {
      for (let h = g + 1; h < groups.length && interN < 4000; h++) {
        for (const x of groups[g].members) {
          for (const y of groups[h].members) {
            interSum += pairScore(idx.get(x.sid), idx.get(y.sid));
            interN++;
            if (interN >= 4000) break;
          }
          if (interN >= 4000) break;
        }
      }
    }

    const intra = intraN ? intraSum / intraN : 0;
    const inter = interN ? interSum / interN : 0;
    const k = groups.length;
    const inGroups = groups.filter((g) => g.members.length >= 2).reduce((n, g) => n + g.members.length, 0);
    const coverage = sessions.length ? inGroups / sessions.length : 0;
    // 目标函数：分离度（轮廓系数简化）+ 入组覆盖率 - 碎片化惩罚
    //   coverage 是关键项：纯分离度会让 a 跑到 0.9（什么都不合并时 intra 最高）
    const objective = intra - inter + beta * coverage - (lambda * k) / Math.max(1, sessions.length);
    curve.push({
      a: m.threshold,
      groups: k,
      coverage: Number(coverage.toFixed(2)),
      intra: Number(intra.toFixed(3)),
      inter: Number(inter.toFixed(3)),
      objective: Number(objective.toFixed(4)),
    });
    // 覆盖率下限：避免 a 高到几乎不合并（单会话组的 intra 天然最高）
    if (coverage >= minCoverage && (!best || objective > best.objective)) {
      best = { a: m.threshold, objective, groups: k, intra, inter, coverage };
    }
  }
  return { best, curve };
}
