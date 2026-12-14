import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeTags, normalizeTag, appendTimeline, emptyState } from "../src/store.mjs";

const w = (tags, name) => (tags.find((t) => t.n.toLowerCase() === name.toLowerCase()) || {}).w;

test("合并：旧标签 ×0.9 衰减，新词累加，上限钳到 1", () => {
  const existing = [
    { n: "PowerShell", w: 0.8 },
    { n: "端口占用", w: 0.7 },
    { n: "netstat", w: 0.5 },
  ];
  const incoming = [
    { n: "powershell", w: 0.6 }, // 大小写不同 + 会被 clamp
    { n: "pptxgenjs", w: 0.8 },
    { n: "幻灯片", w: 0.5 },
  ];
  const { tags, added, boosted } = mergeTags(existing, incoming);
  assert.equal(w(tags, "PowerShell"), 1); // 0.8*0.9+0.6 = 1.32 → 1
  assert.equal(w(tags, "pptxgenjs"), 0.8);
  assert.equal(w(tags, "端口占用"), 0.63);
  assert.equal(w(tags, "netstat"), 0.45);
  assert.deepEqual(added.sort(), ["pptxgenjs", "幻灯片"].sort());
  assert.deepEqual(boosted, ["PowerShell"]); // 名字沿用旧写法，不产生同义词
  assert.equal(tags.length, 5);
});

test("合并：权重低于 minWeight 被淘汰", () => {
  const existing = [{ n: "旧话题", w: 0.16 }];
  const { tags, dropped } = mergeTags(existing, [{ n: "新话题", w: 0.9 }]);
  // 0.16*0.9 = 0.144 < 0.15
  assert.equal(tags.length, 1);
  assert.equal(tags[0].n, "新话题");
  assert.deepEqual(dropped, ["旧话题"]);
});

test("合并：Top-K 截断，最多 8 个", () => {
  const existing = Array.from({ length: 12 }, (_, i) => ({ n: `t${i}`, w: 0.9 - i * 0.01 }));
  const { tags } = mergeTags(existing, []);
  assert.equal(tags.length, 8);
  assert.equal(tags[0].n, "t0");
  assert.ok(tags.every((t, i, a) => i === 0 || a[i - 1].w >= t.w), "按权重降序");
});

test("合并：幂等（同输入重复跑结果一致）", () => {
  const run = () => mergeTags([{ n: "A", w: 0.5 }], [{ n: "a", w: 0.5 }, { n: "B", w: 0.7 }]).tags;
  assert.deepEqual(run(), run());
});

test("标签归一化：全角/标点/空白", () => {
  assert.equal(normalizeTag("  「端口 占用」 "), "端口 占用");
  assert.equal(normalizeTag("PowerShell。"), "powershell");
});

test("时间线：相邻重复去重 + 超过上限丢最早的", () => {
  const s = emptyState("sid", "f.jsonl");
  let tl = appendTimeline(s, [
    { at: "2026-01-01T00:00:00Z", kind: "intent", text: "排查端口", stage: "定位" },
    { at: "2026-01-01T00:00:01Z", kind: "intent", text: "排查端口", stage: "定位" }, // 重复
  ]);
  assert.equal(tl.length, 1);

  tl = appendTimeline({ timeline: [] }, Array.from({ length: 100 }, (_, i) => ({ kind: "intent", text: `第${i}条` })));
  assert.equal(tl.length, 80);
  assert.equal(tl[79].text, "第99条");
});
