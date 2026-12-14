/**
 * 阈值层：a 的确定与评估
 *
 * 用户要求「用 AI 训练判断出 a」。这里 a 不拍脑袋，而是：
 *   1) 在弱标注样本上，网格搜索使 F1 最大的 a（默认）
 *   2) 若样本不足（<8 对），退化为分位数法：取正样本分数的 25% 分位
 *   3) 训练后 a 与 θ 一起持久化，可随时重训
 */
import { score } from "./scorer.mjs";

/** 二分类指标 */
export function metricsFor(samples, model, a) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (const s of samples) {
    const pred = s.p >= a ? 1 : 0;
    if (pred && s.y) tp++;
    else if (pred && !s.y) fp++;
    else if (!pred && s.y) fn++;
    else tn++;
  }
  const P = tp + fp ? tp / (tp + fp) : 0;
  const R = tp + fn ? tp / (tp + fn) : 0;
  const F1 = P + R ? (2 * P * R) / (P + R) : 0;
  return { tp, fp, tn, fn, precision: Number(P.toFixed(3)), recall: Number(R.toFixed(3)), f1: Number(F1.toFixed(3)), support: samples.length };
}

/** 给样本补上分数（samples 只带 x 与 y） */
export function withScores(samples) {
  return samples.map((s) => ({ ...s, p: scoreFromX(s.x) }));
}

/** 用 θ 直接算分数（避免重复提特征） */
export function scoreFromX(x, model) {
  let z = (model?.theta?.bias ?? 0);
  if (!model) return 1 / (1 + Math.exp(-x.reduce((a, b) => a + b, 0)));
  const order = model.features;
  for (let i = 0; i < x.length; i++) z += (model.theta[order[i]] || 0) * x[i];
  return 1 / (1 + Math.exp(-z));
}

/**
 * 网格搜索最佳 a
 * @returns {{threshold:number, metrics:object, curve:Array}}
 */
export function calibrate(scored, model, { range = [0.3, 0.92], step = 0.01 } = {}) {
  if (scored.length < 8) {
    const pos = scored.filter((s) => s.y === 1).map((s) => s.p).sort((a, b) => a - b);
    const fallback = pos.length ? Number(pos[Math.floor(pos.length * 0.25)].toFixed(2)) : 0.55;
    return { threshold: fallback, metrics: metricsFor(scored, model, fallback), curve: [], method: "quantile" };
  }
  const curve = [];
  let best = { a: 0.55, f1: -1, m: null };
  for (let a = range[0]; a <= range[1] + 1e-9; a += step) {
    const m = metricsFor(scored, model, a);
    curve.push({ a: Number(a.toFixed(2)), f1: m.f1, precision: m.precision, recall: m.recall });
    // 先比 F1，再比 precision（宁缺毋滥：错误合并比漏合并更难纠正）
    if (m.f1 > best.f1 + 1e-9 || (Math.abs(m.f1 - best.f1) < 1e-9 && m.precision > (best.m?.precision || 0))) {
      best = { a: Number(a.toFixed(2)), f1: m.f1, m };
    }
  }
  return { threshold: best.a, metrics: best.m, curve, method: "grid-f1" };
}
