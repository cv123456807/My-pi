#!/usr/bin/env node
/**
 * CLI 入口
 *
 *   node bin/cluster.mjs --train          训练 θ + 校准 a，然后重建分组
 *   node bin/cluster.mjs --build          用已保存的模型重建分组
 *   node bin/cluster.mjs --eval           评估当前模型的 P/R/F1
 *   node bin/cluster.mjs --list           打印分组结果
 *   node bin/cluster.mjs --explain <sid1> <sid2>   两个会话的相似度与特征贡献
 *
 * 全部本地计算，0 token。只有标签生成阶段用模型（见 session-tagger）。
 */
import { loadSessions, loadModel, saveModel, loadGroups, saveGroups, loadFeedback, CONFIG } from "../src/store.mjs";
import { trainModel, evaluate } from "../src/train.mjs";
import { buildGroups } from "../src/cluster.mjs";
import { DEFAULT_MODEL, score } from "../src/scorer.mjs";
import { toVector } from "../src/features.mjs";
import { buildTaxonomy } from "../src/taxonomy.mjs";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };

const fmt = (n) => Number(n).toFixed(2);

async function main() {
  const sessions = await loadSessions();
  const cfg = { ...CONFIG, cluster: CONFIG.cluster || {} };
  let model = (await loadModel()) || DEFAULT_MODEL;

  if (has("--explain")) {
    const [a, b] = argv.filter((x) => !x.startsWith("--")).slice(-2);
    const A = sessions.find((s) => s.sid.startsWith(a));
    const B = sessions.find((s) => s.sid.startsWith(b));
    if (!A || !B) return console.log("找不到会话（用 --list 看 sid 前缀）");
    const tax = buildTaxonomy(sessions, cfg.taxonomy);
    const r = score(toVector(A, cfg.vectors, tax), toVector(B, cfg.vectors, tax), model, true);
    console.log(`${A.title}\n  vs ${B.title}`);
    console.log(`  score = ${r.score.toFixed(3)}  (a = ${model.threshold})  =>  ${r.score >= model.threshold ? "同组" : "不同组"}`);
    console.log("  特征贡献:", JSON.stringify(r.contrib));
    return;
  }

  if (has("--train")) {
    const feedback = await loadFeedback();
    const out = trainModel(sessions, cfg, { feedback: feedback.map((f) => f.sample).filter(Boolean) });
    model = out.model;
    await saveModel(model);
    console.log(`训练完成：样本 ${out.model.trained.samples}（正 ${out.model.trained.positives}）`);
    console.log(`损失曲线: ${out.lossCurve.join(" → ")}`);
    console.log(`阈值 a = ${model.threshold}（${out.model.trained.method}）`);
    const m = out.model.trained.metrics;
    console.log(`P=${m.precision} R=${m.recall} F1=${m.f1}`);
    console.log("θ =", JSON.stringify(Object.fromEntries(Object.entries(model.theta).map(([k, v]) => [k, Number(v.toFixed(2))]))));
    // 训练后立刻重建分组
    const built = buildGroups(sessions, { model, mode: cfg.cluster.mode || "best", cfg });
    await saveGroups({ builtAt: new Date().toISOString(), modelThreshold: model.threshold, ...built });
    console.log(`分组：${built.groups.length} 组 / ${sessions.length} 个会话`);
    return;
  }

  if (has("--eval")) {
    const r = evaluate(sessions, cfg, model);
    console.log(`a = ${r.threshold} | P=${r.precision} R=${r.recall} F1=${r.f1} | 样本 ${r.support}（正 ${r.tp + r.fn} / 负 ${r.tn + r.fp}）`);
    console.log("混淆矩阵:", JSON.stringify({ tp: r.tp, fp: r.fp, tn: r.tn, fn: r.fn }));
    return;
  }

  if (has("--list")) {
    const g = (await loadGroups());
    if (!g) return console.log("还没有分组，先跑 --train 或 --build");
    console.log(`阈值 a=${g.modelThreshold} | ${g.groups.length} 组 / ${g.groups.reduce((n, x) => n + x.members.length, 0)} 会话`);
    for (const grp of g.groups) {
      console.log(`\n[${grp.id}] ${grp.label}`);
      console.log(`  ${grp.members.length} 个会话 · ${grp.tags.map((t) => `${t.n}(${t.w})`).join(" ")}`);
      for (const m of grp.members.slice(0, 3)) console.log(`    - ${m.title.slice(0, 40)}`);
      if (grp.members.length > 3) console.log(`    ... 还有 ${grp.members.length - 3} 个`);
    }
    return;
  }

  // 默认 --build
  const built = buildGroups(sessions, { model, mode: cfg.cluster.mode || "best", cfg });
  const data = { builtAt: new Date().toISOString(), modelThreshold: model.threshold, ...built };
  await saveGroups(data);
  console.log(`分组完成：${built.groups.length} 组 / ${sessions.length} 个会话 · a=${model.threshold} · 模式=${built.mode}`);
  for (const g of built.groups) console.log(`  [${g.id}] ${g.label} (${g.members.length})`);
}

main().catch((err) => { console.error("失败:", err.message); console.error(err.stack); process.exit(1); });
