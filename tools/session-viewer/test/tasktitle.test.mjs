/**
 * 任务卡标题的回归测试：标题 = 标签日志 + 原标题的核心任务总结。
 *
 * 重点回归：
 *   1) 手填标题已覆盖当前高权重标签 -> 原样采用，0 token；
 *   2) 出现明显不同的高权重标签 -> 才调模型重组；
 *   3) 模型失败 -> 本地兜底（brief -> 标签 -> summary），且同一标签版本不重试；
 *   4) 手动改标题后缓存失效，按新原标题重新判断。
 *
 * 运行：node --test tools/session-viewer/test/
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

process.env.PI_TITLES_FILE = path.join(os.tmpdir(), `pi-titles-test-${process.pid}.json`);
process.env.PI_TITLE_RULES_FILE = path.join(os.tmpdir(), `pi-title-rules-test-${process.pid}.json`);
const {
  titleCovers, novelHeavyTags, needsRebuild, cleanTitle, leadClause, localTitle,
  taskTitleOf, flushTaskTitles, setTaskTitleLLM, markTaskTitleManual, resetTaskTitleCache, cacheKey, clipTitle,
  setRules, titleRules, forceRecompose, TITLE_RULES,
} = await import("../tasktitle.mjs");

const TAGS = [
  { n: "逻辑视图", w: 0.9 },
  { n: "节点拖拽", w: 0.8 },
];

test("标题覆盖判断：中文子串 / 英文复合词核心词", () => {
  assert.equal(titleCovers("修复逻辑视图开窗", "逻辑视图"), true);
  assert.equal(titleCovers("修复逻辑视图开窗", "session-graph"), false);
  assert.equal(titleCovers("重构 session-graph 存储层", "session-graph"), true);
  assert.equal(titleCovers("", "逻辑视图"), false);
});

test("手填标题已覆盖高权重标签 -> 不重组", () => {
  assert.deepEqual(novelHeavyTags({ originTitle: "实现逻辑视图节点拖拽", tags: TAGS }), []);
  assert.equal(needsRebuild({ originTitle: "实现逻辑视图节点拖拽", tags: TAGS }), false);
});

test("明显不同的高权重标签 -> 需要重组", () => {
  const tags = [...TAGS, { n: "session-tagger", w: 0.9 }];
  assert.equal(novelHeavyTags({ originTitle: "实现逻辑视图节点拖拽", tags }).length, 1);
  assert.equal(needsRebuild({ originTitle: "实现逻辑视图节点拖拽", tags }), true);
});

test("低权重噪声不推动改标题", () => {
  const tags = [{ n: "逻辑视图", w: 0.9 }, { n: "零散想法", w: 0.2 }];
  assert.equal(needsRebuild({ originTitle: "实现逻辑视图节点拖拽", tags }), false);
});

test("标题清洗与截断", () => {
  assert.equal(cleanTitle("「核心任务：修复逻辑视图开窗。」"), "修复逻辑视图开窗");
  assert.equal(cleanTitle('"实现 session 图汇总"'), "实现 session 图汇总");
  assert.equal(cleanTitle(""), "");
});

test("本地兜底顺序：原标题 > brief 主句 > 前两个标签", () => {
  assert.equal(localTitle({ originTitle: "手填的标题", brief: "负责别的东西", tags: TAGS }), "手填的标题");
  assert.equal(
    localTitle({ brief: "负责 pi 会话启动口径与命令对照，产出修正后的启动命令", tags: TAGS }),
    "pi 会话启动口径与命令对照",
  );
  assert.equal(localTitle({ tags: TAGS }), "逻辑视图·节点拖拽");
  assert.equal(leadClause("负责逻辑视图节点拖拽，产出可拖动方块"), "逻辑视图节点拖拽");
});

test("手填标题覆盖全局 -> 直接采用，不调模型", async () => {
  resetTaskTitleCache();
  let calls = 0;
  setTaskTitleLLM(async () => { calls++; return { ok: true, content: '{"title":"不该被使用"}' }; });
  const input = { sid: "s-manual", originTitle: "实现逻辑视图节点拖拽", tags: TAGS, updatedAt: "v1" };
  const r = await taskTitleOf(input);
  assert.equal(r.title, "实现逻辑视图节点拖拽");
  assert.equal(r.source, "manual");
  assert.equal(r.pending, false);
  await flushTaskTitles();
  assert.equal(calls, 0);
});

test("无手填标题 -> 先给本地兜底，后台用模型标题替换", async () => {
  resetTaskTitleCache();
  let calls = 0;
  setTaskTitleLLM(async () => {
    calls++;
    return { ok: true, content: '{"title":"实现任务卡标题自动汇总"}', cost: 0.0002, usage: { input: 320, output: 24 }, model: "stub" };
  });
  const input = { sid: "s-auto", originTitle: "", tags: TAGS, brief: "", summary: "", updatedAt: "v1" };
  const first = await taskTitleOf(input);
  assert.equal(first.pending, true);
  assert.equal(first.title, "逻辑视图·节点拖拽"); // 本地兜底先顶上
  await flushTaskTitles();
  const second = await taskTitleOf(input);
  assert.equal(second.pending, false);
  assert.equal(second.title, "实现任务卡标题自动汇总");
  assert.equal(second.source, "llm");
  assert.equal(calls, 1);
  // 同一个标签版本再次读取：命中缓存，不重复调模型
  await taskTitleOf(input);
  await flushTaskTitles();
  assert.equal(calls, 1);
});

test("基线标题 + 明显不同的新方向 -> 连续两版才重组（防一次性噪声）", async () => {
  resetTaskTitleCache();
  let calls = 0;
  setTaskTitleLLM(async ({ user }) => {
    calls++;
    assert.match(user, /session-tagger/);
    assert.match(user, /标题未覆盖的新方向/);
    return { ok: true, content: '{"title":"实现逻辑视图拖拽与标签联动"}' };
  });
  // 覆盖率 0.9/2.7=0.33，新方向 2 个（session-tagger / 标签联动）
  const tags = [...TAGS, { n: "session-tagger", w: 0.9 }, { n: "标签联动", w: 0.9 }];
  const base = { sid: "s-rebuild", originTitle: "实现逻辑视图节点拖拽", tags };

  // 第一版：判定漂移但不下结论（drift-pending）→ 0 调用
  const v1 = await taskTitleOf({ ...base, updatedAt: "v1" });
  await flushTaskTitles();
  assert.equal(calls, 0);
  assert.equal(v1.title, "实现逻辑视图节点拖拽");

  // 第二版：漂移持续 → 重组
  await taskTitleOf({ ...base, updatedAt: "v2" });
  await flushTaskTitles();
  const r = await taskTitleOf({ ...base, updatedAt: "v2" });
  assert.equal(calls, 1);
  assert.equal(r.title, "实现逻辑视图拖拽与标签联动");
  assert.equal(r.source, "llm");

  // 重组后基线变了，同样的标签不再重复调模型
  await taskTitleOf({ ...base, updatedAt: "v3", originTitle: "" });
  await flushTaskTitles();
  assert.equal(calls, 1);
});

test("模型失败 -> 本地兜底，且同一版本不反复重试", async () => {
  resetTaskTitleCache();
  let calls = 0;
  setTaskTitleLLM(async () => { calls++; return { ok: false, error: "timeout" }; });
  const input = {
    sid: "s-fail",
    originTitle: "",
    tags: TAGS,
    brief: "负责逻辑视图节点拖拽，产出可拖动的方块",
    updatedAt: "v1",
  };
  await taskTitleOf(input);
  await flushTaskTitles();
  const r = await taskTitleOf(input);
  assert.equal(r.title, "逻辑视图节点拖拽");
  assert.equal(r.source, "local");
  assert.equal(r.error, "timeout");
  await taskTitleOf(input);
  await flushTaskTitles();
  assert.equal(calls, 1);
});

test("手填标题：保护期内不重组，过后漂移持续才重组", async () => {
  resetTaskTitleCache();
  let calls = 0;
  setTaskTitleLLM(async () => { calls++; return { ok: true, content: '{"title":"模型标题"}' }; });
  const base = { sid: "s-edit", originTitle: "", tags: TAGS, updatedAt: "2026-12-13T10:00:00.000Z" };
  await taskTitleOf(base);
  await flushTaskTitles();
  assert.equal(calls, 1);

  // 用户手填：立刻站住
  markTaskTitleManual("s-edit", "前端并行协同视图");
  const manual = await taskTitleOf({ ...base, originTitle: "前端并行协同视图" });
  assert.equal(manual.title, "前端并行协同视图");
  assert.equal(manual.source, "manual");
  await flushTaskTitles();
  assert.equal(calls, 1);

  const drifting = { ...base, originTitle: "前端并行协同视图", tags: [...TAGS, { n: "session-tagger", w: 0.9 }, { n: "标签联动", w: 0.9 }] };
  const manualAt = Date.now();

  // 1) 保护期内（10 分钟）：无论漂移两次都不重组
  await taskTitleOf({ ...drifting, updatedAt: "v2", now: manualAt + 1000 });
  await flushTaskTitles();
  await taskTitleOf({ ...drifting, updatedAt: "v3", now: manualAt + 2000 });
  await flushTaskTitles();
  assert.equal(calls, 1, "手改保护期内不得被自动覆盖");

  // 2) 保护期后：漂移已经在保护期内累积够了 → 一次就重组
  await taskTitleOf({ ...drifting, updatedAt: "v4", now: manualAt + 11 * 60 * 1000 });
  await flushTaskTitles();
  assert.equal(calls, 2);
  const done = await taskTitleOf({ ...drifting, updatedAt: "v4", now: manualAt + 11 * 60 * 1000 });
  assert.equal(done.title, "模型标题");
  assert.equal(done.source, "llm");

  // 3) 重组后的新基线同样受保护：标签不变就不再调模型
  await taskTitleOf({ ...drifting, updatedAt: "v5", now: manualAt + 12 * 60 * 1000, originTitle: "" });
  await flushTaskTitles();
  assert.equal(calls, 2);
});


test("缓存键随标签版本变化", () => {
  const a = cacheKey({ tags: TAGS, updatedAt: "v1" });
  const b = cacheKey({ tags: TAGS, updatedAt: "v2" });
  const c = cacheKey({ tags: TAGS.map((t) => ({ ...t, w: 0.5 })), updatedAt: "v1" });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

/* ==================== 新判定算法的纯函数测试 ==================== */
const { titleDrift, shouldRecompose, isRefinement } = await import("../tasktitle.mjs");

test("漂移量化：覆盖率 / 新方向 / 细分不算新方向", () => {
  const tags = [
    { n: "pi会话去重", w: 1.0 },
    { n: "窗口聚焦", w: 1.0 },
    { n: "单元测试", w: 0.9 },
    { n: "逻辑视图", w: 0.9 },
  ];
  const d = titleDrift({ originTitle: "修复pi会话重复开窗", tags });
  assert.ok(d.coverage < 0.5, `coverage=${d.coverage}`);
  assert.equal(d.novel.length, 4);

  // 标题已覆盖的标签不重复计新方向
  const d2 = titleDrift({ originTitle: "实现逻辑视图节点拖拽", tags: TAGS });
  assert.equal(d2.coverage, 1);
  assert.deepEqual(d2.novel, []);

  // 细分标签（去重 vs pi会话去重）不算新方向
  assert.equal(isRefinement("去重", ["pi会话去重"]), true);
  assert.equal(isRefinement("窗口聚焦", ["pi会话去重"]), false);

  // 没有标签 = 没方向，覆盖率视为 1
  assert.equal(titleDrift({ originTitle: "任意标题", tags: [] }).coverage, 1);
});

test("重组判定：三道门槛 + 持续性 + 手改保护期", () => {
  const drifting = [
    { n: "session-tagger", w: 0.9 },
    { n: "标签联动", w: 0.9 },
    { n: "逻辑视图", w: 0.9 },
  ];
  // 覆盖率 0.9/2.7 = 0.33 < 0.5，新方向 2 个，权重 1.8
  const first = shouldRecompose({ originTitle: "实现逻辑视图节点拖拽", tags: drifting, now: 0 });
  assert.equal(first.reason, "drift-pending");
  assert.equal(first.driftRun, 1);

  const second = shouldRecompose({ originTitle: "实现逻辑视图节点拖拽", tags: drifting, driftRun: 1, now: 0 });
  assert.equal(second.reason, "drift-confirmed");
  assert.equal(second.recompose, true);

  // 只有一个新方向 → 不动
  const one = shouldRecompose({ originTitle: "实现逻辑视图节点拖拽", tags: [...TAGS, { n: "session-tagger", w: 0.9 }], now: 0 });
  assert.equal(one.recompose, false);
  assert.equal(one.reason, "baseline-fits");

  // 手改后保护期内：即使漂移确认也不重组，但 driftRun 继续累加
  const cooled = shouldRecompose({
    originTitle: "实现逻辑视图节点拖拽",
    tags: drifting,
    driftRun: 5,
    manualAt: new Date(1000).toISOString(),
    now: 1000 + TITLE_RULES.COOLDOWN_MS - 1,
  });
  assert.equal(cooled.recompose, false);
  assert.equal(cooled.reason, "manual-cooldown");

  // 无基线 → 一定要生成
  assert.equal(shouldRecompose({ originTitle: "", tags: [] }).recompose, true);
});

test("标题截断：不在词中间切断（模型超长时）", () => {
  // 只超软上限一点：整句保留，不切
  assert.equal(clipTitle("实现pi多子任务与CHANGELOG自动更新", 16), "实现pi多子任务与CHANGELOG自动更新");
  for (const s of ["修复逻辑视图双击打开与pi入口接线", "GitHub PR 评审复测与贡献说明", "实现pi多子任务与CHANGELOG自动更新"]) {
    const out = clipTitle(s, 16);
    assert.ok(out.length <= 22, `${out} 超长`);
    assert.ok(!/[、，,·:：\s]$/.test(out), `${out} 以分隔符结尾`);
    assert.ok(!/[A-Za-z]{1,3}$/.test(out) || s.endsWith(out), `${out} 以半个英文词结尾`);
  }
});

test("参数可调：钳区间 + 立即生效", async () => {
  const r = await setRules({ MIN_COVERAGE: 5, MIN_NOVEL_N: 0, PERSIST: 9, COOLDOWN_MIN: 100, MIN_NOVEL_W: -3 });
  assert.equal(r.MIN_COVERAGE, 0.95, "上限钳到 0.95");
  assert.equal(r.MIN_NOVEL_N, 1, "至少 1 个新方向");
  assert.equal(r.PERSIST, 5, "连续版本上限 5");
  assert.equal(r.COOLDOWN_MS, 60 * 60000, "保护期上限 60 分钟");
  assert.equal(r.MIN_NOVEL_W, 0.3, "下限钳到 0.3");
  assert.deepEqual(titleRules(), r, "改完立即生效");

  // 放宽后：一个 0.9 的新标签就够触发（演示松紧差异）
  const loose = shouldRecompose({ originTitle: "实现逻辑视图节点拖拽", tags: [...TAGS, { n: "session-tagger", w: 0.9 }], now: 0 });
  assert.equal(loose.reason, "drift-pending");

  await setRules(TITLE_RULES); // 还原默认
  assert.equal(titleRules().MIN_NOVEL_N, 2);
});

test("强制重组：忽略保护期，直接调模型", async () => {
  resetTaskTitleCache();
  let calls = 0;
  setTaskTitleLLM(async () => { calls++; return { ok: true, content: '{"title":"强制重组后的标题"}' }; });
  const base = { sid: "s-force", originTitle: "手填标题", tags: [{ n: "逻辑视图", w: 0.9 }], updatedAt: "k1" };

  await taskTitleOf(base);
  await flushTaskTitles();
  assert.equal(calls, 0, "方向没变 + 手填 → 0 调用");

  markTaskTitleManual("s-force", "手填标题");
  const r = await forceRecompose({ ...base, originTitle: "手填标题" });
  assert.equal(calls, 1, "强制重组必须调一次模型");
  assert.equal(r.title, "强制重组后的标题");
  assert.equal(r.source, "llm");
});
