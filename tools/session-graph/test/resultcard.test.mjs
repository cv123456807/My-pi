/**
 * 结果卡解析的回归测试（准确率优先：模板不能被误判成真结果）
 * 运行：node --test tools/session-graph/test/
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractResultCard, realValue } from "../src/resultcard.mjs";

const realCard = [
  "已完成。",
  "",
  "## 结果卡",
  "- 状态：完成",
  "- 摘要：实现了节点拖拽与箭头重连",
  "- 改动文件：graph.html、viewer.mjs",
  "- 验证方式：手动拖拽 3 次，边跟随正确",
  "- 遗留问题：无",
].join("\n");

test("真实结果卡：识别字段并归一化状态", () => {
  const r = extractResultCard(realCard);
  assert.equal(r.found, true);
  assert.equal(r.status, "done");
  assert.match(r.summary, /拖拽/);
  assert.match(r.files, /graph\.html/);
});

test("代码围栏里的文档模板不算结果", () => {
  const text = ["文档示例：", "", "```markdown", "## 结果卡", "- 状态：完成 / 部分完成 / 未完成", "- 摘要：一句话结论", "```", "以上是格式。"].join("\n");
  assert.equal(extractResultCard(text).found, false);
});

test("不带围栏的占位模板也不算结果", () => {
  const text = "## 结果卡\n- 状态：完成 / 部分完成 / 未完成\n- 摘要：一句话结论\n- 改动文件：...";
  assert.equal(extractResultCard(text).found, false);
});

test("要求子 pi 输出模板时不会误报", () => {
  const text = "请按下面格式输出：\n## 结果卡\n- 状态：...\n- 摘要：...\n- 改动文件：...";
  assert.equal(extractResultCard(text).found, false);
});

test("部分完成 / 未完成映射正确", () => {
  assert.equal(extractResultCard("## 结果卡\n- 状态：部分完成\n- 摘要：拖拽已做，缩放未做").status, "partial");
  assert.equal(extractResultCard("## 结果卡\n- 状态：未完成\n- 摘要：缺少依赖").status, "blocked");
});

test("没有结果卡时返回空对象（交给调用方决定是否兜底）", () => {
  const r = extractResultCard("只是普通聊天，没有结果卡。");
  assert.equal(r.found, false);
  assert.equal(r.status, "unknown");
  assert.equal(r.summary, "");
});

test("realValue：占位符与多选模板都视为空", () => {
  for (const bad of ["...", "…", "一句话结论", "完成 / 部分完成 / 未完成", "无 / ...", "TBD", "-"]) {
    assert.equal(realValue(bad), false, bad);
  }
  for (const ok of ["完成", "已修复解析器误报", "2/3 子任务合并"]) {
    assert.equal(realValue(ok), true, ok);
  }
});
