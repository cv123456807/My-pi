/**
 * 表征层：会话标签组 -> 稀疏向量；φ(A,B) 特征工程
 *
 * 为什么用特征工程而不是端到端深度模型：
 *   1) 样本只有几十到几百，深度模型必然过拟合；
 *   2) 特征可解释，出问题能一眼看出是哪个维度判错；
 *   3) 打分器（scorer）是纯函数 + 向量参数 θ，随时可换成神经网络而不动上层。
 */

/** 标签名归一化：与 tagger 保持一致（小写 + 去标点 + 去空白） */
export const normTag = (n) =>
  String(n || "")
    .replace(/[\u3000\s]+/g, " ")
    .replace(/^[\s"'`《》「」()（）\[\]·、,，.。:：;；!！?？-]+|[\s"'`《》「」()（）\[\]·、,，.。:：;；!！?？-]+$/g, "")
    .toLowerCase();

/**
 * 会话 -> { vec: Map<tag, weight>, top, cwd, at }
 * weight 变换：sqrt 抑制高频大权重标签的统治力
 */
export function toVector(session, cfg, tax) {
  const t = cfg?.weightTransform || "sqrt";
  const minW = cfg?.minWeight ?? 0.15;
  const maxN = cfg?.maxTagsPerSession ?? 10;
  const vec = new Map();
  let top = null;
  const idf = tax?.idf;
  for (const tag of (session.tags || []).slice(0, maxN)) {
    const name = normTag(tag.n);
    if (!name) continue;
    const w = Number(tag.w) || 0;
    if (w < minW) continue;
    const base = t === "sqrt" ? Math.sqrt(w) : t === "log" ? Math.log1p(w * 9) / Math.log(10) : w;
    // IDF：出现在越多会话里的标签（powershell / windows / pi）区分度越低
    const wt = idf ? base * (idf.get(name) ?? 1) : base;
    vec.set(name, Math.max(vec.get(name) || 0, wt));
    if (!top || wt > top.w) top = { n: name, w: wt };
    // 语义归一层：把标签映射到归一主题（~前缀），让「同主题不同措辞」也能在余弦上重合
    if (tax?.tagToCluster) {
      const hit = tax.tagToCluster.get(name);
      if (hit) {
        const key = "~" + hit.label;
        const cw = wt * 0.85;
        vec.set(key, Math.max(vec.get(key) || 0, cw));
      }
    }
  }
  return { vec, top, cwd: session.cwd || "", at: Date.parse(session.lastAt || 0) || 0 };
}

/** 单位化，供余弦使用 */
function unit(vec) {
  let s = 0;
  for (const v of vec.values()) s += v * v;
  s = Math.sqrt(s) || 1;
  return s;
}

const dot = (a, b) => {
  let s = 0;
  for (const [k, v] of a) { const w = b.get(k); if (w) s += v * w; }
  return s;
};

/** 字符集合，用于中文部分匹配 */
const chars = (s) => new Set(String(s).replace(/\s+/g, ""));
const cjkChars = (s) => new Set((String(s).match(/[\u4e00-\u9fa5]/g) || []));
const asciiTokens = (s) => new Set((String(s).toLowerCase().match(/[a-z0-9]+/g) || []).filter((t) => t.length > 1));
const bigrams = (s) => {
  const out = new Set();
  const str = String(s).replace(/\s+/g, "");
  if (str.length <= 2) { out.add(str); return out; }
  for (let i = 0; i + 1 < str.length; i++) out.add(str.slice(i, i + 2));
  return out;
};
const jaccardSet = (A, B) => {
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
};
const overlapCoeff = (A, B) => {
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
};
/** 最长公共前缀长度（中文里前缀≈子话题：蓝牙适配器 / 蓝牙连接选项 -> 蓝牙） */
const lcpLen = (a, b) => {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i++;
  return i;
};

/**
 * φ(A,B) —— 全部落在 [0,1]，顺序必须与 config.features.list 一致
 * @returns {Array<number>}
 */
export function phi(A, B, order) {
  const names = order || ["cosine", "wjaccard", "topHit", "coverage", "overlap", "theme", "fuzzy", "prefix", "timeProx", "sameCwd"];
  const ua = unit(A.vec), ub = unit(B.vec);

  let minSum = 0, maxSum = 0, inter = 0, massA = 0, massB = 0;
  const union = new Set([...A.vec.keys(), ...B.vec.keys()]);
  for (const k of union) {
    const a = A.vec.get(k) || 0, b = B.vec.get(k) || 0;
    minSum += Math.min(a, b);
    maxSum += Math.max(a, b);
    massA += a; massB += b;
    if (a && b) inter++;
  }

  const f = {
    cosine: ua && ub ? dot(A.vec, B.vec) / (ua * ub) : 0,
    wjaccard: maxSum ? minSum / maxSum : 0,
    topHit: (A.top && B.vec.has(A.top.n) ? A.top.w : 0) + (B.top && A.vec.has(B.top.n) ? B.top.w : 0),
    coverage: Math.min(A.vec.size, B.vec.size) ? inter / Math.min(A.vec.size, B.vec.size) : 0,
    // 共享质量 / 较小一方的总质量：共享一个通用词不会饱和
    overlap: Math.min(massA, massB) ? minSum / Math.min(massA, massB) : 0,
    theme: 0,
    fuzzy: 0,
    prefix: 0,
    timeProx: 0,
    sameCwd: 0,
  };
  f.topHit = Math.min(1, f.topHit);

  // theme：归一主题集合的 Jaccard（语义层是否指向同一话题）
  {
    const ta = new Set(), tb = new Set();
    for (const k of A.vec.keys()) if (k.startsWith("~")) ta.add(k);
    for (const k of B.vec.keys()) if (k.startsWith("~")) tb.add(k);
    f.theme = jaccardSet(ta, tb);
  }

  // fuzzy：标签名两两比较。中文用 bigram；纯英文用 token 重叠
  // （否则 PowerShell 与 windows 会因为共享字母而被误判为相似）
  let best = 0, bestPrefix = 0;
  for (const [na] of A.vec) {
    const ba = bigrams(na), ca = cjkChars(na), ta = asciiTokens(na);
    for (const [nb] of B.vec) {
      if (na === nb) continue;
      const cjk = overlapCoeff(ca, cjkChars(nb));
      const latin = overlapCoeff(ta, asciiTokens(nb));
      const v = Math.max(jaccardSet(ba, bigrams(nb)), 0.85 * Math.max(cjk, latin));
      if (v > best) best = v;
      const l = lcpLen(na, nb);
      const bothCjk = /^[一-龥]/.test(na) && /^[一-龥]/.test(nb);
      if (bothCjk && l >= 2) bestPrefix = Math.max(bestPrefix, Math.min(1, l / 4));
    }
  }
  f.fuzzy = Math.min(1, best);
  f.prefix = bestPrefix;

  if (A.at && B.at) {
    const hours = Math.abs(A.at - B.at) / 36e5;
    f.timeProx = Math.exp(-hours / 168); // 一周内 ≈1，越远越接近 0
  }
  f.sameCwd = A.cwd && B.cwd && A.cwd.toLowerCase() === B.cwd.toLowerCase() ? 1 : 0;

  return names.map((k) => Number.isFinite(f[k]) ? Math.max(0, Math.min(1, f[k])) : 0);
}

/** 大组标签聚合：组内所有标签按权重池化后归一 */
export function aggregateTags(vectorList, { max = 6 } = {}) {
  const pool = new Map();
  for (const v of vectorList) {
    for (const [k, w] of v.vec) pool.set(k, (pool.get(k) || 0) + w);
  }
  const total = [...pool.values()].reduce((a, b) => a + b, 0) || 1;
  return [...pool.entries()]
    .map(([n, w]) => ({ n, w: Number((w / total).toFixed(3)) }))
    .sort((a, b) => b.w - a.w || a.n.localeCompare(b.n))
    .slice(0, max);
}
