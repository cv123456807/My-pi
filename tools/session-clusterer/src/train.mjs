/**
 * 训练层：弱监督样本构造 + 逻辑回归 + 阈值校准
 *
 * 为什么要弱监督：
 *   标签系统已经产出了高质量的标签权重，这本身就是免费的监督信号。
 *   「共享高权重标签 = 应该同组」「零共享 = 不该同组」是强先验，
 *   不需要人工标注就能训练出可用的 θ 和 a，token 成本为 0。
 *
 * 增量演进路径：
 *   前端「加入此组 / 拆出新组」的操作可以写成 {x, y} 追加到 feedback.jsonl，
 *   train() 会自动并入，这就是在线学习（见 loadFeedback）。
 */
import { toVector, phi, normTag } from "./features.mjs";
import { buildTaxonomy } from "./taxonomy.mjs";
import { fit, score, DEFAULT_MODEL, FEATURES } from "./scorer.mjs";
import { calibrate, metricsFor } from "./threshold.mjs";
import { pickThresholdByClustering } from "./cluster.mjs";

/** 构造弱监督样本对 */
export function buildWeakSamples(sessions, cfg) {
  const th = cfg?.train?.positiveTagWeight ?? 0.6;
  const tax = buildTaxonomy(sessions, cfg?.taxonomy);
  const themeOf = (s) => {
    const out = new Map();
    for (const tg of s.tags || []) {
      const hit = tax.tagToCluster.get(normTag(tg.n));
      if (!hit) continue;
      out.set(hit.id, Math.max(out.get(hit.id) || 0, Number(tg.w) || 0));
    }
    return out; // 归一主题 -> 该会话在此主题上的最强权重
  };
  const prepared = sessions
    .map((s) => ({
      sid: s.sid,
      v: toVector(s, cfg?.vectors, tax),
      strong: new Set((s.tags || []).filter((t) => (t.w || 0) >= th).map((t) => normTag(t.n))),
      all: new Set((s.tags || []).map((t) => normTag(t.n))),
      themes: themeOf(s),
    }))
    .filter((s) => s.v.vec.size > 0);

  const positives = [], negatives = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const A = prepared[i], B = prepared[j];
      const sharedStrong = [...A.strong].filter((k) => B.strong.has(k)).length;
      const anyShared = [...A.all].filter((k) => B.all.has(k)).length;
      // 语义层面的相关：共享同一个归一主题，且双方在该主题上都有分量
      const sharedTheme = [...A.themes.entries()].some(([id, w]) => w >= 0.5 && (B.themes.get(id) || 0) >= 0.5);
      const x = phi(A.v, B.v, FEATURES);
      const fuzzy = x[FEATURES.indexOf("fuzzy")];
      if (sharedStrong >= 1 || sharedTheme) positives.push({ x, y: 1, a: A.sid, b: B.sid });
      else if (anyShared === 0 && !sharedTheme && fuzzy < 0.3) negatives.push({ x, y: 0, a: A.sid, b: B.sid });
    }
  }

  // 控制样本规模：正样本全留（罕见），负样本下采样到 2 倍，避免类别极端不平衡
  const maxPos = cfg?.train?.maxPositivePairs ?? 400;
  const maxNeg = Math.min(cfg?.train?.maxNegativePairs ?? 800, Math.max(positives.length * 2, 120));
  const shuffle = (arr) => {
    const c = [...arr];
    for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; }
    return c;
  };
  const pos = shuffle(positives).slice(0, maxPos);
  const neg = shuffle(negatives).slice(0, maxNeg);
  return { samples: shuffle([...pos, ...neg]), stats: { positives: pos.length, negatives: neg.length, rawPositives: positives.length, rawNegatives: negatives.length } };
}

/**
 * 训练：θ <- SGD，a <- 网格搜索，返回完整模型对象
 */
export function trainModel(sessions, cfg, { feedback = [], base = DEFAULT_MODEL } = {}) {
  const { samples, stats } = buildWeakSamples(sessions, cfg);
  const all = [...samples, ...feedback];
  if (!all.length) return { model: { ...base }, stats, metrics: null, curve: [] };

  const { theta, history } = fit(all, {
    order: FEATURES,
    theta: base.theta,
    epochs: cfg?.train?.epochs ?? 300,
    priorStrength: cfg?.train?.priorStrength ?? 0.15,
    lr: cfg?.train?.learningRate ?? 0.35,
    l2: cfg?.train?.l2 ?? 0.002,
  });

  const model = { ...base, version: base.version, features: FEATURES, theta, threshold: base.threshold };

  // 用新 θ 给样本打分，先算 pair 级 F1 作诊断
  const scored = all.map((s) => ({ ...s, p: scoreFromX(s.x, model) }));
  const pair = calibrate(scored, model, {
    range: cfg?.train?.thresholdRange ?? [0.3, 0.92],
    step: cfg?.train?.thresholdStep ?? 0.01,
  });

  // 真正用于分组的是「聚类目标函数」选出的 a：
  // pair-F1 只关心两两判断，聚类还关心组数与组间分离度
  const cl = pickThresholdByClustering(sessions, model, cfg, {
    range: cfg?.cluster?.thresholdRange ?? [0.3, 0.9],
    step: cfg?.cluster?.thresholdStep ?? 0.05,
    lambda: cfg?.cluster?.penaltyLambda ?? 0.2,
    beta: cfg?.cluster?.coverageBeta ?? 0.6,
    mode: cfg?.cluster?.mode ?? "best",
    minCoverage: cfg?.cluster?.minCoverage ?? 0.5,
  });

  model.threshold = cl.best ? cl.best.a : pair.threshold;
  model.trained = {
    at: new Date().toISOString(),
    samples: all.length,
    positives: all.filter((s) => s.y === 1).length,
    metrics: pair.metrics,          // pair 级诊断
    method: cl.best ? "cluster-objective" : pair.method,
    pairThreshold: pair.threshold,
    cluster: cl.best,
    clusterCurve: cl.curve,
    lossCurve: history,
    weakStats: stats,
  };
  return { model, stats, metrics: pair.metrics, cluster: cl, curve: pair.curve, lossCurve: history };
}

function scoreFromX(x, model) {
  let z = model.theta.bias || 0;
  const order = model.features || FEATURES;
  for (let i = 0; i < x.length; i++) z += (model.theta[order[i]] || 0) * x[i];
  return 1 / (1 + Math.exp(-z));
}

/** 评估当前模型（含混淆矩阵） */
export function evaluate(sessions, cfg, model) {
  const { samples, stats } = buildWeakSamples(sessions, cfg);
  const scored = samples.map((s) => ({ ...s, p: scoreFromX(s.x, model) }));
  return { ...metricsFor(scored, model, model.threshold), stats, threshold: model.threshold };
}

/** 读取用户反馈（未来接入前端操作） */
export function feedbackFrom(records, ctx) {
  return (records || []).map((r) => ({
    x: phi(toVector(r.a, ctx?.vectors), toVector(r.b, ctx?.vectors), FEATURES),
    y: r.same ? 1 : 0,
  }));
}
