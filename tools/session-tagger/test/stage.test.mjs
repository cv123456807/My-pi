import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyStage,
  extractIntent,
  isTrivial,
  intentKey,
  advanceStage,
  stageFlow,
  titleFromIntent,
  STAGES,
  outcomeText,
  leadClause,
  clipTitleSmart,
  REWORK,
} from "../src/stage.mjs";

test("阶段判定：用户措辞 → 阶段", () => {
  const cases = [
    ["我的脚本报错了，还是不行", REWORK],
    ["帮我改一下配置，加一个 port 字段", "实施"],
    ["这个报错是什么原因？", "定位"],
    ["为什么启动失败？", "定位"],
    ["帮我写个脚本把 CSV 转成 Excel", "实施"],
    ["跑一下测试验证一下", "验证"],
    ["可以了，谢谢", "收尾"],
    ["这几个方案有什么区别，推荐哪个", "探索"],
  ];
  for (const [text, want] of cases) {
    const got = classifyStage(text).stage;
    assert.equal(got, want, `「${text}」应判为 ${want}，实际 ${got}`);
  }
});

test("阶段判定：工具信号只在措辞弱时起作用", () => {
  // 无明显动词，但全是写操作 → 实施
  const r = classifyStage("那个东西", { toolNames: ["write", "edit", "write"] });
  assert.equal(r.stage, "实施");
  // 只读工具 → 定位
  assert.equal(classifyStage("这个", { toolNames: ["read", "grep"] }).stage, "定位");
});

test("阶段判定：hasError 强制返工", () => {
  assert.equal(classifyStage("继续上次的改动", { hasError: true }).stage, REWORK);
});

test("阶段推进：只前进不回退", () => {
  assert.equal(advanceStage("", "实施").action, "init");
  assert.equal(advanceStage("定位", "实施").stage, "实施");
  assert.equal(advanceStage("实施", "定位").stage, "实施"); // 不回退
  assert.equal(advanceStage("实施", REWORK).stage, REWORK);
  assert.equal(advanceStage(REWORK, "验证").stage, "验证");
  assert.equal(advanceStage("收尾", "收尾").action, "hold");
  assert.equal(STAGES.length, 5);
});

test("意图抽取：去客套、取首句、可截断、路径只留末段", () => {
  assert.equal(extractIntent("帮我改一下 D:/x 的配置，加一个 port 字段"), "改一下 x 的配置，加一个 port 字段");
  assert.equal(extractIntent("请解释为什么这里会报错？后面再说"), "解释为什么这里会报错");
  assert.equal(extractIntent("D:\\Desktop\\springboot\\src，你看下这个"), "springboot/src，你看下这个");
  assert.ok(extractIntent("很长的一句话".repeat(20), 20).length <= 20);
  assert.equal(extractIntent(""), "");
});

test("零信息轮次识别", () => {
  for (const t of ["继续", "好的", "嗯", "OK", "可以", "？", ""]) assert.equal(isTrivial(t), true, t);
  for (const t of ["帮我看看端口为什么被占用", "fix the crash in auth"]) assert.equal(isTrivial(t), false, t);
});

test("意图指纹：大小写/标点/空白归一后相同", () => {
  assert.equal(intentKey("修复 端口占用!"), intentKey("修复端口占用。"));
  assert.notEqual(intentKey("修复端口占用"), intentKey("整理成PPT"));
});

test("阶段流转与标题", () => {
  const tl = [
    { stage: "探索" },
    { stage: "探索" },
    { stage: "定位" },
    { stage: "" },
    { stage: "实施" },
  ];
  assert.deepEqual(stageFlow(tl), ["探索", "定位", "实施"]);
  assert.equal(titleFromIntent("把排查过程整理成 PPT", 16).length <= 16, true);
});

test("产出抽取：取结论句、去客套、截断", () => {
  assert.equal(outcomeText("好的，我先看下代码。"), "我先看下代码");
  assert.equal(outcomeText("已定位到 PID 8824，是旧 node 进程。"), "已定位到 PID 8824，是旧 node 进程");
  assert.equal(
    outcomeText("先跑 netstat 拿到 PID。然后 Get-Process 看是谁。已经把它杀掉了。"),
    "已经把它杀掉了",
  );
  assert.ok(outcomeText("很长的结论".repeat(30), 20).length <= 21);
  assert.equal(outcomeText(""), "");
  assert.equal(outcomeText("```\ncode only\n```"), "");
});

test("标题：brief 主句优先于早期意图", () => {
  assert.equal(leadClause("负责校验任务卡可执行性，产出空任务结论与补填建议。"), "校验任务卡可执行性");
  assert.equal(leadClause("排查端口占用，产出定位结论"), "排查端口占用");
  assert.equal(leadClause(""), "");
});

test("标题截断：不在词中间切断", () => {
  // 以前硬切 16 字会得到「我意思是直接弹出逻辑视图独立的窗」
  assert.equal(
    titleFromIntent("我意思是直接弹出逻辑视图独立的窗口，但不重复打开"),
    "我意思是直接弹出逻辑视图独立的窗口",
  );
  assert.equal(leadClause("负责蓝牙硬件故障诊断与PowerShell修复，产出排查文档"), "蓝牙硬件故障诊断与PowerShell修复");
  assert.equal(leadClause("负责 Pi 会话用量与仓库状态斜杠命令的需求分析与实现"), "Pi 会话用量与仓库状态斜杠命令");
  assert.equal(titleFromIntent("短标题"), "短标题");
  // 末尾不留分隔符
  for (const t of ["A 很长的中文标题测试用例一二三四五六七八", "很长的一段没有断点的标题内容测试"]) {
    assert.ok(!/[、，,·:：\s]$/.test(clipTitleSmart(t)), t);
  }
});

test("标题截断：优先在标点处收尾（不留下半截）", () => {
  assert.equal(
    leadClause("负责 Pi 会话用量与仓库状态斜杠命令的需求分析、PR 评审与贡献说明"),
    "Pi 会话用量与仓库状态斜杠命令的需求分析",
  );
});
