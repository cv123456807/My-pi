/**
 * 空节点汇总（0 token）的单元测试：
 *   - 标题：直接子节点标题 -> 一句概要（公共核心 / 主题词 / 首个 + 等N项）；
 *   - 标签组：直接子节点标签 -> 概率并集；有自己的会话时与自己的标签日志合并；
 *   - 范围和层级：只吃直接子节点，不跨层、不混入孙节点。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  summarizeTitles, directChildren, aggregateGraphTags, unionTagGroups, mergeTagGroups, rootTitleOf,
} from "../src/store.mjs";

test("空节点标题：多个子节点有公共核心 -> 用核心", () => {
  assert.equal(summarizeTitles(["修复逻辑视图重复开窗", "修复逻辑视图删除会话"]), "修复逻辑视图");
  // 题材不同但有共同主题词
  assert.equal(summarizeTitles(["修复蓝牙连接", "蓝牙配对失败"]), "蓝牙");
});

test("空节点标题：泛动词不单独当标题，退化成首个 + 等N项", () => {
  assert.equal(summarizeTitles(["实现拖拽", "实现缩放"]), "实现拖拽 等2项");
  // 标题太长时按断点截断，不会出现半截英文
  const long = summarizeTitles(["实现逻辑视图节点拖拽与缩放交互", "标签系统增量更新与命中率"]);
  assert.ok(long.length <= 20, long);
});

test("空节点标题：只有一个子节点直接用；噪音标题（未命名）不参与", () => {
  assert.equal(summarizeTitles(["实现拖拽"]), "实现拖拽");
  assert.equal(summarizeTitles(["未命名", "未命名会话"]), "");
  assert.equal(summarizeTitles([]), "");
  assert.equal(summarizeTitles(["未命名", "修复逻辑视图"]), "修复逻辑视图");
});

test("标签组：直接子节点并集用概率并集，hits 记录被几个会话支持", () => {
  const tags = unionTagGroups([
    [{ n: "逻辑视图", w: 0.8 }, { n: "拖拽", w: 0.4 }],
    [{ n: "逻辑视图", w: 0.6 }],
  ]);
  const view = tags.find((t) => t.n === "逻辑视图");
  assert.ok(view);
  assert.equal(view.hits, 2);
  assert.equal(view.w, 0.92); // 1-(1-0.8)(1-0.6)
  assert.equal(tags.find((t) => t.n === "拖拽").hits, 1);
});

test("标签组：原标签组 + 标签日志 -> 合并并标出来源", () => {
  const merged = mergeTagGroups(
    [{ n: "逻辑视图", w: 0.8 }, { n: "标签", w: 0.5 }],
    [{ n: "逻辑视图", w: 0.6 }, { n: "token", w: 0.7 }],
  );
  assert.deepEqual(merged.map((t) => [t.n, t.src]), [
    ["逻辑视图", "both"],
    ["token", "own"],
    ["标签", "child"],
  ]);
});

test("只汇总直接子节点：孙节点不参与，非 hub 节点也支持", () => {
  const graph = {
    nodes: {
      hub: { id: "hub", kind: "hub" },
      a: { id: "a", kind: "session" },
      b: { id: "b", kind: "session" },
      c: { id: "c", kind: "session" },
      d: { id: "d", kind: "session" },
    },
    edges: [
      { from: "hub", to: "a" },
      { from: "hub", to: "b" },
      { from: "b", to: "c" },
      { from: "c", to: "d" },
    ],
  };
  const tagsByNode = { a: [{ n: "A", w: 0.5 }], b: [{ n: "B", w: 0.5 }], c: [{ n: "C", w: 0.5 }], d: [{ n: "D", w: 0.5 }] };
  assert.deepEqual(directChildren(graph, "hub").map((n) => n.id), ["a", "b"]);
  // 全图口径（旧行为）不变
  assert.deepEqual(aggregateGraphTags(graph, tagsByNode).map((t) => t.n).sort(), ["A", "B", "C", "D"]);
  // 指定父节点只吃直接子节点
  assert.deepEqual(aggregateGraphTags(graph, tagsByNode, { parentId: "hub" }).map((t) => t.n), ["A", "B"]);
  assert.deepEqual(aggregateGraphTags(graph, tagsByNode, { parentId: "b" }).map((t) => t.n), ["C"]);
});

test("根节点标题：手填 > 自己的标题 > 子节点标题概要（含会话标题）", () => {
  const graph = {
    name: "",
    nodes: {
      hub: { id: "hub", kind: "hub", title: "" },
      a: { id: "a", kind: "session", title: "", sessionId: "s-a" },
      b: { id: "b", kind: "session", title: "修复逻辑视图删除会话" },
    },
    edges: [{ from: "hub", to: "a" }, { from: "hub", to: "b" }],
  };
  // 子节点没标题时用会话标题补，再汇总
  const titleOfSession = (sid) => (sid === "s-a" ? "修复逻辑视图重复开窗" : "");
  assert.equal(rootTitleOf(graph, titleOfSession), "修复逻辑视图");
  // 根节点自己的标题优先于子节点概要
  graph.nodes.hub.title = "逻辑视图·任务";
  assert.equal(rootTitleOf(graph, titleOfSession), "逻辑视图·任务");
  // 手填名字权重最高
  graph.name = "我的项目";
  assert.equal(rootTitleOf(graph, titleOfSession), "我的项目");
  // 什么都取不到 -> 空串，由调用方决定占位
  const bare = {
    name: "",
    nodes: { hub: { id: "hub", kind: "hub", title: "" }, a: { id: "a", kind: "session", title: "" } },
    edges: [{ from: "hub", to: "a" }],
  };
  assert.equal(rootTitleOf(bare), "");
  assert.equal(rootTitleOf(null), "");
});
