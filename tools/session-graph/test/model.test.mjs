/**
 * v2 根节点模型的单元测试：
 *   - 新图 = 空根节点 + 会话 a 作为直接子节点；
 *   - 根节点可以有自己的 pi 会话，但不与子节点共用；
 *   - 根节点起初为空，不继承 a 的标题/标签。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createGraph, rootChildNodes, rootOwnSession, MODEL_VERSION,
} from "../src/store.mjs";

test("createGraph：根节点为空，会话 a 是根节点的直接子节点", () => {
  const g = createGraph({ sessionId: "sid-a", file: "a.jsonl", title: "会话 a 的标题", cwd: "/work" });
  assert.equal(g.modelVersion, MODEL_VERSION);
  assert.equal(g.name, "");
  assert.equal(g.nameAuto, false);
  assert.equal(g.rootSessionId, null);
  assert.equal(g.rootFile, null);
  assert.equal(g.nodes.hub.kind, "hub");
  assert.equal(g.nodes.hub.role, "root");
  assert.equal(g.nodes.hub.title, "");
  assert.equal(g.nodes.hub.sessionId, null);

  const child = Object.values(g.nodes).find((n) => n.kind === "session" && n.sessionId === "sid-a");
  assert.ok(child, "会话 a 应该是一个会话节点");
  assert.equal(child.role, "child");
  assert.equal(child.title, "会话 a 的标题");
  assert.deepEqual(g.edges, [{ from: "hub", to: child.id }]);
  assert.deepEqual(rootChildNodes(g).map((n) => n.id), [child.id]);
});

test("后来创建的根级子节点与会话 a 同级", () => {
  const g = createGraph({ sessionId: "sid-a", file: "a.jsonl", title: "a" });
  const a = Object.values(g.nodes).find((n) => n.sessionId === "sid-a");
  const b = { id: "nb", kind: "session", role: "child", sessionId: "sid-b", file: "b.jsonl", parentNodeId: "hub" };
  g.nodes[b.id] = b;
  g.edges.push({ from: "hub", to: b.id });
  assert.deepEqual(rootChildNodes(g).map((n) => n.sessionId), ["sid-a", "sid-b"]);
  // 两者都直接挂在 hub 下，没有 a → b
  assert.ok(!g.edges.some((e) => e.from === a.id && e.to === b.id));
});

test("根节点自己的 pi 会话独立存储，不被当成子节点", () => {
  const g = createGraph({ sessionId: "sid-a", file: "a.jsonl", title: "a" });
  g.nodes.hub.sessionId = "sid-root";
  g.nodes.hub.file = "root.jsonl";
  g.rootSessionId = "sid-root";
  g.rootFile = "root.jsonl";
  assert.deepEqual(rootOwnSession(g), { sessionId: "sid-root", file: "root.jsonl" });
  assert.deepEqual(rootChildNodes(g).map((n) => n.sessionId), ["sid-a"]);
});
