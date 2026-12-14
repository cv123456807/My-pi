import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// config.mjs 在首次 import 时就把 STATE_DIR 定死了，所以这里必须提前设好；
// 每个用例开始前清空这个目录，否则状态文件会跨用例串。
const SHARED_STATE = join(tmpdir(), "tagger-state-shared");
process.env.PI_TAG_STATE_DIR = SHARED_STATE;
import { rmSync } from "node:fs";
import { mkdirSync } from "node:fs";

/** 造一份 pi 会话 JSONL（只保留标签系统关心的字段） */
function sessionJsonl(turns) {
  const lines = [JSON.stringify({ type: "session", id: "s" })];
  let parent = null;
  let i = 0;
  for (const t of turns) {
    const uid = `u${i++}`;
    lines.push(
      JSON.stringify({
        id: uid,
        parentId: parent,
        type: "message",
        timestamp: `2026-01-01T00:0${i}:00.000Z`,
        message: { role: "user", content: [{ type: "text", text: t.user }] },
      }),
    );
    const aid = `a${i}`;
    lines.push(
      JSON.stringify({
        id: aid,
        parentId: uid,
        type: "message",
        timestamp: `2026-01-01T00:0${i}:30.000Z`,
        message: { role: "assistant", content: [{ type: "text", text: t.assistant || "" }] },
      }),
    );
    parent = aid;
  }
  return lines.join("\n") + "\n";
}

async function setup(turns) {
  const dir = await mkdtemp(join(tmpdir(), "tagger-"));
  // 清空共享状态目录（STATE_DIR 在模块加载时就固定了）
  rmSync(SHARED_STATE, { recursive: true, force: true });
  mkdirSync(SHARED_STATE, { recursive: true });
  const stateDir = SHARED_STATE;
  const file = join(dir, "2026-01-01T00-00-00_a1b2c3d4-0000-0000-0000-000000000001.jsonl");
  await writeFile(file, sessionJsonl(turns), "utf8");
  const { updateIntent, updateOutcome } = await import("../src/fast.mjs");
  const { loadState } = await import("../src/store.mjs");
  const { statePath } = await import("../src/config.mjs");
  return { dir, stateDir, file, updateIntent, updateOutcome, loadState, statePath };
}

test("快通道：用户提交即写意图/阶段，0 token", async () => {
  const ctx = await setup([
    { user: "我的 PowerShell 脚本报端口占用，帮我排查一下", assistant: "先跑 netstat" },
    { user: "继续" , assistant: "好的" },
    { user: "帮我改一下脚本，加一个超时参数", assistant: "改好了" },
  ]);
  try {
    const r = await ctx.updateIntent({ file: ctx.file });
    assert.equal(r.ok, true);
    assert.equal(r.cost, 0);
    assert.equal(r.newIntents, 2, "「继续」这种零信息轮次不进时间线");
    assert.equal(r.stage, "实施", "阶段只前进：定位 → 实施");
    assert.equal(r.now, "改一下脚本，加一个超时参数");

    const sid = "a1b2c3d4-0000-0000-0000-000000000001";
    const st = await ctx.loadState(sid, ctx.file);
    assert.equal(st.fastCursor, 3);
    assert.equal(st.cursor, 0, "快通道不碰慢通道游标");
    assert.equal(st.timeline.length, 2);
    assert.deepEqual(st.timeline.map((e) => e.kind), ["intent", "intent"]);
    assert.equal(st.timeline[0].stage, "定位");
    assert.ok(st.title, "首条意图直接生成标题");
    assert.equal(st.tags.length, 0, "快通道绝不写标签");
    assert.equal(st.totals.tokensIn, 0, "全程 0 token");
  } finally {
    await rm(ctx.dir, { recursive: true, force: true });
  }
});

test("快通道：重复触发幂等，不产生重复时间线", async () => {
  const ctx = await setup([{ user: "实现一个 CSV 转 Excel 的脚本", assistant: "好的" }]);
  try {
    await ctx.updateIntent({ file: ctx.file });
    const second = await ctx.updateIntent({ file: ctx.file });
    assert.equal(second.skipped, true);
    assert.equal(second.reason, "no-new-turns");
    const st = await ctx.loadState("a1b2c3d4-0000-0000-0000-000000000001", ctx.file);
    assert.equal(st.timeline.length, 1);
  } finally {
    await rm(ctx.dir, { recursive: true, force: true });
  }
});

test("快通道：增量只处理新轮（游标生效）", async () => {
  const ctx = await setup([{ user: "排查端口占用", assistant: "ok" }]);
  try {
    await ctx.updateIntent({ file: ctx.file });
    // 会话继续追加一轮
    const extra = sessionJsonl([
      { user: "排查端口占用", assistant: "ok" },
      { user: "把过程整理成 PPT", assistant: "已生成" },
    ]);
    await writeFile(ctx.file, extra, "utf8");
    const r = await ctx.updateIntent({ file: ctx.file });
    assert.equal(r.newIntents, 1);
    assert.equal(r.scanned, 1, "只扫了新增的那 1 轮");
    const st = await ctx.loadState("a1b2c3d4-0000-0000-0000-000000000001", ctx.file);
    assert.equal(st.now, "把过程整理成 PPT");
  } finally {
    await rm(ctx.dir, { recursive: true, force: true });
  }
});

test("产出通道：每轮意图都配一条产出（不再是 N 意图 1 结果）", async () => {
  const ctx = await setup([
    { user: "排查端口占用", assistant: "先跑 netstat。已定位到 PID 8824。" },
    { user: "帮我改一下脚本，加超时参数", assistant: "改好了，默认 30s。" },
  ]);
  try {
    const r = await ctx.updateOutcome({ file: ctx.file });
    assert.equal(r.ok, true);
    assert.equal(r.newResults, 2);
    assert.equal(r.cost, 0);
    const st = await ctx.loadState("a1b2c3d4-0000-0000-0000-000000000001", ctx.file);
    assert.equal(st.resultCursor, 2);
    assert.equal(st.timeline.length, 2);
    assert.deepEqual(st.timeline.map((e) => e.kind), ["result", "result"]);
    assert.equal(st.timeline[0].text, "已定位到 PID 8824");
    assert.equal(st.timeline[1].text, "改好了，默认 30s");
  } finally {
    await rm(ctx.dir, { recursive: true, force: true });
  }
});

test("产出通道：最后一轮还没答完时不推进游标", async () => {
  const ctx = await setup([{ user: "排查端口占用", assistant: "已定位到 PID 8824。" }]);
  try {
    const second = sessionJsonl([
      { user: "排查端口占用", assistant: "已定位到 PID 8824。" },
      { user: "把过程整理成 PPT", assistant: "" }, // 还在生成
    ]);
    await writeFile(ctx.file, second, "utf8");
    const r = await ctx.updateOutcome({ file: ctx.file });
    assert.equal(r.ok, true);
    const st = await ctx.loadState("a1b2c3d4-0000-0000-0000-000000000001", ctx.file);
    assert.equal(st.timeline.length, 1, "只给已答完的那一轮写产出");
    assert.equal(st.resultCursor, 1, "游标停在未完成的那一轮之前");
  } finally {
    await rm(ctx.dir, { recursive: true, force: true });
  }
});
