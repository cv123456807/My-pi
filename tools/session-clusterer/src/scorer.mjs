/**
 * 打分器：s(A,B) = σ(θ·φ(A,B) + b)
 *
 * 可训练性设计：
 *   - θ 是一个扁平数值向量，与特征名一一对应
 *   - 训练 = 逻辑回归（SGD + L2），特征标准化由模型自身承担
 *   - 想换更深的模型：只要实现 { score(a,b,model), train(samples,opts) } 两个函数，
 *     上层 cluster.mjs 完全不感知
 */
import { phi } from "./features.mjs";

export const FEATURES = ["cosine", "wjaccard", "topHit", "coverage", "overlap", "theme", "fuzzy", "prefix", "timeProx", "sameCwd"];

export const DEFAULT_MODEL = {
  version: 1,
  features: FEATURES,
  // 初始化权重：偏向「标签重合」与「字符部分匹配」，时间/目录只作微调
  theta: {
    bias: -2.4,
    cosine: 2.6,
    wjaccard: 1.8,
    topHit: 0.9,
    coverage: 0.6,
    overlap: 0.8,
    theme: 2.0,
    fuzzy: 1.1,
    prefix: 2.2,
    timeProx: 0.25,
    sameCwd: 0.45,
  },
  threshold: 0.55,   // a：可被 calibration 覆盖
  trained: null,     // {at, samples, metrics, epochs}
};

const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/** 打分并可选返回解释，便于日志与调试 */
export function score(A, B, model = DEFAULT_MODEL, withExplain = false) {
  const order = model.features || FEATURES;
  const x = phi(A, B, order);
  let z = model.theta.bias || 0;
  for (let i = 0; i < x.length; i++) z += (model.theta[order[i]] || 0) * x[i];
  const s = sigmoid(z);
  if (!withExplain) return s;
  const contrib = {};
  for (let i = 0; i < x.length; i++) contrib[order[i]] = Number(((model.theta[order[i]] || 0) * x[i]).toFixed(3));
  return { score: s, z: Number(z.toFixed(3)), features: x, contrib };
}

/**
 * 逻辑回归训练（全批量梯度下降，样本少、维度低，够用且无依赖）
 * @param {Array<{x:number[], y:0|1}>} samples
 */
export function fit(samples, { order = FEATURES, theta: init = DEFAULT_MODEL.theta, epochs = 300, lr = 0.35, l2 = 0.002, prior = DEFAULT_MODEL.theta, priorStrength = 0.15 } = {}) {
  const theta = { ...init };
  const n = samples.length;
  if (!n) return { theta, history: [] };
  const history = [];

  for (let e = 0; e < epochs; e++) {
    const g = { bias: 0 };
    for (const f of order) g[f] = 0;
    let loss = 0;

    for (const s of samples) {
      let z = theta.bias || 0;
      for (let i = 0; i < order.length; i++) z += (theta[order[i]] || 0) * s.x[i];
      const p = sigmoid(z);
      const d = p - s.y;
      loss += -(s.y * Math.log(p + 1e-9) + (1 - s.y) * Math.log(1 - p + 1e-9));
      g.bias += d;
      for (let i = 0; i < order.length; i++) g[order[i]] += d * s.x[i];
    }

    theta.bias -= lr * (g.bias / n);
    for (const f of order) {
      // 数据梯度 + L2 + 向先验的软约束（样本少时避免过拟合到「只有近似重复才算相似」）
      const pull = priorStrength * ((theta[f] || 0) - (prior[f] || 0));
      theta[f] -= lr * (g[f] / n + l2 * (theta[f] || 0) + pull);
    }

    if (e % 20 === 0 || e === epochs - 1) history.push(Number((loss / n).toFixed(4)));
  }
  return { theta, history };
}
