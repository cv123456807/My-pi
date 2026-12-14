/**
 * 图结构自愈的回归测试：历史数据里的坏结构读一次就该修好，且幂等。
 * 运行：node --test tools/session-graph/test/
 *
 * v2 模型：根节点（hub）是唯一锚点，起初为空；
 * 会话 a 与后来创建的根级子节点同级，都是根节点的直接子节点。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { repairGraph, MODEL_VERSION } from "../src/store.mjs";

const node = (id, extra = {}) => ({ id, kind: "session", role: "child", x: 0, y: 0, ...extra });
const hub = (extra = {}) => ({ id: "hub", kind: "hub", role: "root", title: "", x: 0, y: 0, ...extra });

test("旧模型迁移：会话 a 从主会话降为根节点的直接子节点，根节点清空继承来的标题", () => {
  const g = {
    name: "会话 a 的标题",
    nameAuto: true,
    rootSessionId: "s-a",
    rootFile: "a.jsonl",
    nodes: { hub: hub({ title: "会话 a 的标题" }), r: node("r", { role: "root", sessionId: "s-a", file: "a.jsonl" }) },
    edges: [{ from: "hub", to: "r" }],
  };
  const fixes = repairGraph(g);
  assert.ok(fixes.some((f) => /升级根节点模型/.test(f)));
  assert.equal(g.nodes.r.role, "child");
  assert.equal(g.nodes.r.parentNodeId, "hub");
  assert.equal(g.name, "");
  assert.equal(g.rootSessionId, null);
  assert.equal(g.rootFile, null);
  assert.equal(g.nodes.hub.title, "");
  assert.equal(g.modelVersion, MODEL_VERSION);
  assert.deepEqual(g.edges, [{ from: "hub", to: "r" }]);
  assert.deepEqual(repairGraph(g), [], "迁移只执行一次，第二次修复应为空");
});

test("孤立方块按 parentNodeId 挂回，没有父线索时挂到根节点", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a"), c: node("c", { x: 400, y: 200, parentNodeId: "a" }), d: node("d") },
    edges: [{ from: "hub", to: "a" }],
  };
  const fixes = repairGraph(g);
  assert.ok(fixes.some((f) => /补回父链接/.test(f)));
  assert.deepEqual(g.edges, [
    { from: "hub", to: "a" },
    { from: "a", to: "c" },
    { from: "hub", to: "d" },
  ]);
  assert.equal(g.nodes.c.parentNodeId, "a");
  // 幂等
  assert.deepEqual(repairGraph(g), []);
});

test("最早创建的会话 a 和后来创建的根级子节点同级（都直接挂根节点）", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a"), b: node("b"), c: node("c") },
    edges: [{ from: "hub", to: "a" }, { from: "hub", to: "b" }, { from: "hub", to: "c" }],
  };
  assert.deepEqual(repairGraph(g), []);
  assert.deepEqual(g.edges.filter((e) => e.to === "a" || e.to === "b" || e.to === "c"), [
    { from: "hub", to: "a" },
    { from: "hub", to: "b" },
    { from: "hub", to: "c" },
  ]);
});

test("根节点自己的会话不会同时被挂成子节点", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub({ sessionId: "root-sid", file: "root.jsonl" }), a: node("a", { sessionId: "root-sid" }) },
    edges: [{ from: "hub", to: "a" }],
  };
  const fixes = repairGraph(g);
  assert.ok(fixes.some((f) => /根节点会话不重复挂成子节点/.test(f)));
  assert.equal(g.nodes.a, undefined);
  assert.equal(g.nodes.hub.sessionId, "root-sid");
});

test("悬空边 / 自环 / 指向根节点的边被删除", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a"), c: node("c") },
    edges: [
      { from: "hub", to: "a" },
      { from: "x", to: "c" },
      { from: "hub", to: "hub" },
      { from: "c", to: "c" },
    ],
  };
  repairGraph(g);
  assert.ok(!g.edges.some((e) => e.from === "x" || e.to === "hub" || e.from === e.to));
});

test("一个子只能有一个父：重复父边只保留一条", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a"), b: node("b") },
    edges: [{ from: "hub", to: "a" }, { from: "hub", to: "b" }, { from: "a", to: "b" }],
  };
  repairGraph(g);
  assert.equal(g.edges.filter((e) => e.to === "b").length, 1);
});

test("环被打断并重新挂到根节点上", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a"), b: node("b") },
    edges: [{ from: "hub", to: "a" }, { from: "a", to: "b" }, { from: "b", to: "a" }],
  };
  const fixes = repairGraph(g);
  assert.ok(fixes.some((f) => /断开环|移除重复父边/.test(f)));
  // 从根节点能走到所有节点
  const reach = new Set(["hub"]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of g.edges) {
      if (reach.has(e.from) && !reach.has(e.to)) { reach.add(e.to); grew = true; }
    }
  }
  for (const id of Object.keys(g.nodes)) assert.ok(reach.has(id), id);
});

test("空节点可以独立存在：挂在它下面的会话不会被拉回根节点", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: {
      hub: hub(),
      t: { id: "t", kind: "note", role: "note", title: "修改指令", x: 900, y: 300 },
      a: node("a"),
    },
    edges: [{ from: "hub", to: "a" }, { from: "t", to: "a2" }],
  };
  g.nodes.a2 = node("a2");
  const fixes = repairGraph(g);
  // t 没有任何父边 → 它是合法根；a2 挂在它下面，不能被“环自愈”拉回 hub
  assert.ok(!g.edges.some((e) => e.from === "hub" && e.to === "a2"), "a2 不该被挂到 hub");
  assert.ok(g.edges.some((e) => e.from === "t" && e.to === "a2"), "t → a2 保持");
  assert.ok(!fixes.some((f) => /重新挂载 a2/.test(f)));
  assert.equal(g.nodes.t.kind, "note");
  assert.ok(!g.nodes.t.sessionId, "默认空节点没有会话（可后续双击创建）");
  assert.deepEqual(repairGraph(g), [], "幂等：第二次不再修复");
});

test("空节点缺坐标会被补齐（写盘后仍能画出方块）", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), t: { id: "t", kind: "note", role: "note", title: "空" } },
    edges: [],
  };
  const fixes = repairGraph(g);
  assert.ok(fixes.some((f) => /补齐空节点坐标/.test(f)));
  assert.ok(Number.isFinite(g.nodes.t.x) && Number.isFinite(g.nodes.t.y));
});

test("用户明确断开的会话方块（parentNodeId=null）不会被自动挂回根节点", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a", { parentNodeId: null }), b: node("b") },
    edges: [{ from: "hub", to: "b" }],
  };
  const fixes = repairGraph(g);
  assert.ok(!g.edges.some((e) => e.to === "a"), "a 保持独立，没有被补父边");
  assert.ok(!fixes.some((f) => /补回父链接 hub→a|补回父链接 hub→a/.test(f)));
  assert.deepEqual(repairGraph(g), [], "幂等");
});

test("有父线索但边丢了的会话方块仍会自愈（历史数据兼容）", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), a: node("a"), b: node("b", { parentNodeId: "a" }) },
    edges: [{ from: "hub", to: "a" }],
  };
  const fixes = repairGraph(g);
  assert.ok(g.edges.some((e) => e.from === "a" && e.to === "b"), "按 parentNodeId 补回 a→b");
  assert.ok(fixes.some((f) => /补回父链接/.test(f)));
});

test("空节点自己的 pi 会话（双击创建）会被保留，不会被结构自愈清掉", () => {
  const g = {
    modelVersion: MODEL_VERSION,
    nodes: { hub: hub(), t: { id: "t", kind: "note", role: "note", title: "修改指令", sessionId: "s-own", file: null, x: 900, y: 300 } },
    edges: [],
  };
  const fixes = repairGraph(g);
  assert.equal(g.nodes.t.kind, "note");
  assert.equal(g.nodes.t.role, "note");
  assert.equal(g.nodes.t.sessionId, "s-own", "自有会话的 sessionId 必须保留");
  assert.ok(!fixes.some((f) => /空节点/.test(f) && /清|删/.test(f)));
  assert.deepEqual(repairGraph(g), [], "幂等");
});
