#!/usr/bin/env node
/**
 * 把「任务卡标题」统一回写为会话状态标题（state.title）
 *
 * 为什么需要：
 *   标题原本有两套生产者（tagger 的 brief 主句 / viewer 的命名器），
 *   于是出现「任务卡标题 ≠ 手动输入标题 ≠ 日志首行」的三方不一致。
 *   现在以 tasktitle 为唯一产出点，回写 state.title 并重生成 .log.md。
 *
 * 用法：
 *   node bin/sync-titles.mjs           # 全量对齐（有基线的 0 调用，没标题的才调模型）
 *   node bin/sync-titles.mjs <sid>     # 只对齐一个会话
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { STATE_DIR } from "../../session-tagger/src/config.mjs";
import { taskTitleOf, flushTaskTitles } from "../tasktitle.mjs";

const only = process.argv[2] || "";
const files = (await readdir(STATE_DIR)).filter((f) => f.endsWith(".json")).filter((f) => (only ? f.startsWith(only) : true));

let n = 0;
for (const f of files) {
  let st;
  try {
    st = JSON.parse(await readFile(path.join(STATE_DIR, f), "utf8"));
  } catch {
    continue;
  }
  const r = await taskTitleOf({
    sid: st.sessionId,
    file: st.file,
    // 手填过的才把手填值当原标题；其余交给缓存/本地规则
    originTitle: st.titleSource === "manual" ? st.title : "",
    tags: st.tags || [],
    brief: st.brief || "",
    summary: st.summary || "",
    history: st.history || [],
    updatedAt: st.slowUpdatedAt || st.updatedAt || "",
    stage: st.stage || "",
    now: st.now || "",
  });
  const mark = r.title === st.title ? "=" : "→";
  console.log(`${mark} ${r.title || "(空)".padEnd(22)}  [${r.source}]  ${st.title || "-"}`);
  n++;
}
await flushTaskTitles();
console.log(`\n对齐 ${n} 个会话`);
