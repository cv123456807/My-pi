/**
 * 语义归一层：标签级聚类（两级聚类的前半段）
 *
 * 问题：LLM 生成的标签是自由文本，「蓝牙适配器掉线」和「蓝牙连接选项消失」
 *      语义几乎相同，但字符串不重合 -> 余弦相似度 = 0 -> 会话永远分不到一组。
 *
 * 解法：先把标签聚成「归一主题」（taxonomy），再把会话向量同时写入
 *      原始标签与归一主题（~前缀），让同主题会话在余弦上真的相似。
 *
 * 成本：标签词表 ~150 个 -> 150² 次字符串比较，毫秒级，0 token。
 * 可扩展：将来接入 embedding，只需替换 tagSim 一个函数。
 */
import { normTag } from "./features.mjs";

const bigrams = (s) => {
  const out = new Set();
  const str = s.replace(/\s+/g, "");
  if (str.length <= 2) { out.add(str); return out; }
  for (let i = 0; i + 1 < str.length; i++) out.add(str.slice(i, i + 2));
  return out;
};
const cjkChars = (s) => new Set(s.match(/[\u4e00-\u9fa5]/g) || []);
const asciiTokens = (s) => new Set((s.toLowerCase().match(/[a-z0-9]+/g) || []).filter((t) => t.length > 1));
const overlapCoeff = (A, B) => {
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
};
const jaccard = (A, B) => {
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
};
const lcp = (a, b) => {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i++;
  return i;
};

/**
 * 标签相似度（可替换为 embedding 余弦）
 * 三个信号：公共前缀（子话题）、中文双字重合、英文词元重合
 */
export function tagSim(a, b) {
  if (a === b) return 1;
  const bothCjk = /^[一-龥]/.test(a) && /^[一-龥]/.test(b);
  // 中文前缀 = 子话题（蓝牙适配器掉线 / 蓝牙连接选项消失 -> 蓝牙）
  const prefScore = bothCjk && lcp(a, b) >= 2 ? Math.min(1, lcp(a, b) / 3) : 0;
  const big = jaccard(bigrams(a), bigrams(b));
  const cjk = overlapCoeff(cjkChars(a), cjkChars(b));
  // 英文只认词元重合（adb 与 adult数据集 的字符前缀毫无意义）
  const latin = overlapCoeff(asciiTokens(a), asciiTokens(b));
  return Math.max(prefScore, big, 0.85 * Math.max(cjk, latin));
}

/** 一组标签的公共前缀（长度 >=2 才有意义），否则取权重最高的那个 */
function clusterLabel(names, weights) {
  if (names.length === 1) return names[0].trim();
  let pre = names[0];
  for (const n of names.slice(1)) {
    let i = 0;
    while (i < Math.min(pre.length, n.length) && pre[i] === n[i]) i++;
    pre = pre.slice(0, i);
    if (pre.length < 2) break;
  }
  // 标签：优先公共中文前缀，否则取权重最高者（并保留原文大小写更易读）
  if (pre.length >= 2 && /^[一-龥]/.test(pre)) return pre.trim();
  return names.reduce((best, n) => (weights.get(n) > weights.get(best) ? n : best), names[0]).trim();
}

/**
 * @param {Array} sessions [{tags:[{n,w}]}]
 * @returns {{clusters:Array, tagToCluster:Map, labelToId:Map, tags:number}}
 */
export function buildTaxonomy(sessions, { threshold = 0.62 } = {}) {
  const weight = new Map(); // 归一化标签名 -> 累计权重（代表「这个词有多重要」）
  for (const s of sessions) {
    for (const t of s.tags || []) {
      const k = normTag(t.n);
      if (!k) continue;
      weight.set(k, Math.max(weight.get(k) || 0, Number(t.w) || 0));
    }
  }

  const names = [...weight.keys()].sort((a, b) => weight.get(b) - weight.get(a) || a.localeCompare(b));
  const clusters = []; // {id, label, members:[]}
  const tagToCluster = new Map();

  for (const name of names) {
    let best = null;
    for (const c of clusters) {
      // 与簇内已有代表比较，取最大相似度
      let sim = 0;
      for (const m of c.members) {
        const v = tagSim(name, m);
        if (v > sim) sim = v;
        if (sim >= threshold) break;
      }
      if (!best || sim > best.sim) best = { c, sim };
    }
    if (best && best.sim >= threshold) {
      best.c.members.push(name);
      best.c.weight += weight.get(name) || 0;
    } else {
      clusters.push({ members: [name], weight: weight.get(name) || 0 });
    }
  }

  // 生成标签与映射
  const out = [];
  const labelToId = new Map();
  for (const c of clusters) {
    if (c.members.length < 1) continue;
    let label = clusterLabel(c.members, weight);
    // 防止两个簇撞名
    if (labelToId.has(label)) label = `${label}-${out.length + 1}`;
    const id = `t${out.length + 1}`;
    labelToId.set(label, id);
    out.push({
      id,
      label,
      members: c.members,
      weight: Number(Math.min(1, c.weight / Math.max(1, c.members.length)).toFixed(3)),
    });
    for (const m of c.members) tagToCluster.set(m, { id, label });
  }

  // 文档频率与 IDF：区分度加权（通用词降权，专有话题加权）
  const df = new Map();
  for (const s of sessions) {
    const seen = new Set();
    for (const tg of s.tags || []) {
      const k = normTag(tg.n);
      if (k && !seen.has(k)) { seen.add(k); df.set(k, (df.get(k) || 0) + 1); }
    }
  }
  const n = Math.max(1, sessions.length);
  const rawIdf = new Map();
  let sum = 0;
  for (const [k, v] of df) {
    const val = Math.log((n + 1) / (v + 1)) + 1;
    rawIdf.set(k, val);
    sum += val;
  }
  const mean = sum / Math.max(1, rawIdf.size);
  const idf = new Map();
  for (const [k, v] of rawIdf) idf.set(k, Number((v / (mean || 1)).toFixed(3)));

  return { clusters: out, tagToCluster, labelToId, df, idf, n, tagCount: names.length };
}

/** 给大组标签：优先用归一主题名（可读性远好于零散标签） */
export function canonicalTags(tags, tagToCluster, { max = 6, amplify = 1 } = {}) {
  const pool = new Map();
  for (const t of tags) {
    const k = normTag(t.n);
    const hit = tagToCluster.get(k);
    const name = hit ? hit.label : t.n;
    pool.set(name, (pool.get(name) || 0) + (Number(t.w) || 0) * (hit ? amplify : 0.6));
  }
  const total = [...pool.values()].reduce((a, b) => a + b, 0) || 1;
  return [...pool.entries()]
    .map(([n, w]) => ({ n, w: Number((w / total).toFixed(3)) }))
    .sort((a, b) => b.w - a.w || a.n.localeCompare(b.n))
    .slice(0, max);
}
