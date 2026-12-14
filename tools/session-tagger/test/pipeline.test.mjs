import { test } from "node:test";
import assert from "node:assert/strict";
import { sampleRounds, conversationTurns, activeBranch, readSessionFile } from "../src/extract.mjs";
import { renderLog } from "../src/log.mjs";
import { emptyState } from "../src/store.mjs";

const mkTurns = (n) =>
  Array.from({ length: n }, (_, i) => ({ user: `问题${i}`, assistant: `答案${i}`, tools: [], ts: null }));

test("采样：不超过上限，且一定包含最后一轮（结论所在）", () => {
  const turns = mkTurns(12);
  const { excerpts, sampled, covered } = sampleRounds(turns, 0, { maxTurnsPerUpdate: 8 });
  assert.equal(sampled, 8);
  assert.equal(excerpts.length, 8);
  assert.equal(excerpts[excerpts.length - 1].i, 11, "末轮必看");
  assert.equal(excerpts[0].i, 0, "首轮也看");
  assert.equal(covered, 12);
  // 均匀分布：相邻间隔都在 1~2 之间，不是「只取前 8 轮」
  for (let k = 1; k < excerpts.length; k++) {
    const gap = excerpts[k].i - excerpts[k - 1].i;
    assert.ok(gap >= 1 && gap <= 2, `间隔异常: ${gap}`);
  }
});

test("采样：轮数不足上限时全取", () => {
  const { excerpts } = sampleRounds(mkTurns(3), 0, { maxTurnsPerUpdate: 8 });
  assert.deepEqual(excerpts.map((e) => e.i), [0, 1, 2]);
});

test("采样：从游标之后开始，不重读历史", () => {
  const { excerpts } = sampleRounds(mkTurns(10), 7, { maxTurnsPerUpdate: 8 });
  assert.deepEqual(excerpts.map((e) => e.i), [7, 8, 9]);
});

test("切轮：只留人说的话，丢弃 thinking / toolCall", () => {
  const entries = [
    { id: "a1", parentId: null, type: "message", message: { role: "user", content: [{ type: "text", text: "问一句" }] } },
    {
      id: "a2",
      parentId: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "很长的思考" },
          { type: "toolCall", name: "bash", input: {} },
          { type: "text", text: "答一句" },
        ],
      },
    },
  ];
  const turns = conversationTurns(activeBranch(entries));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].user, "问一句");
  assert.equal(turns[0].assistant, "答一句");
  assert.deepEqual(turns[0].tools, ["bash"]); // 工具名只做阶段信号，不进提示词
});

test("分支：沿 parentId 回溯，排除分叉兄弟节点", () => {
  const entries = [
    { id: "r", parentId: null, type: "message", message: { role: "user", content: "根" } },
    { id: "x", parentId: "r", type: "message", message: { role: "assistant", content: "被放弃的分支" } },
    { id: "y", parentId: "r", type: "message", message: { role: "assistant", content: "当前分支" } },
  ];
  const branch = activeBranch(entries);
  assert.deepEqual(branch.map((e) => e.id), ["r", "y"]);
});

test("解析：坏行跳过，不影响整份会话", () => {
  const text = [
    '{"type":"session","id":"s1"}',
    '{"id":"a1","type":"message","message":{"role":"user","content":"hi"}}',
    '{"id":"a2","trunc', // 半行
  ].join("\n");
  const { header, entries } = readSessionFile(text);
  assert.equal(header.id, "s1");
  assert.equal(entries.length, 1);
});

test("日志：任务发展概要在前，标签被压缩到一行", () => {
  const state = emptyState("sid", "f.jsonl");
  state.title = "排查端口占用";
  state.stage = "实施";
  state.now = "把排查过程整理成 PPT";
  state.brief = "负责排查脚本故障，产出汇报幻灯片";
  state.summary = "定位到 PID 8824 是旧 node 进程";
  state.tags = [{ n: "PowerShell", w: 1 }, { n: "pptxgenjs", w: 0.8 }];
  state.timeline = [
    { at: "2026-01-01T14:02:00Z", kind: "intent", text: "排查 PowerShell 端口占用", stage: "定位" },
    { at: "2026-01-01T14:03:00Z", kind: "result", text: "定位到 PID 8824", stage: "实施" },
  ];
  const md = renderLog(state);
  assert.ok(md.includes("## 当前状态"));
  assert.ok(md.includes("## 阶段时间线"));
  assert.ok(md.includes("### " ) === false);
  assert.ok(md.indexOf("## 阶段时间线") < md.indexOf("## 标签（辅助索引）"), "时间线必须在标签之前");
  assert.ok(md.includes("**意图** 排查 PowerShell 端口占用"));
  assert.ok(md.includes("`PowerShell` 1.00 · `pptxgenjs` 0.80"), "标签压成一行");
  assert.ok(md.includes("阶段流转"));
  assert.ok(!md.includes("<details>"), "前端 md() 不支持 details，不能用折叠标签");
});
