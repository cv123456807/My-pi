/**
 * 提示词层：可替换的最小提示词模板（扩展点）
 *
 * 预算控制：
 *   system ≈ 300 字符，payload ≈ 1200 字符，输出 ≈ 150 tokens
 *   一次增量更新总共 < 800 tokens，成本约 $0.0004
 */

export const SYSTEM_PROMPT =
  "你是会话标签提取器。只输出严格 JSON，无解释、无 markdown 围栏。" +
  '格式：{"tags":[{"n":"标签名","w":0.0-1.0}],"summary":"一句话总结(≤40字)","brief":"模块职责(≤40字)"}。' +
  "规则：\n" +
  "1) 标签 3-6 个，每个是完整的名词短语，禁止输出半个词（不要 fetch_conten 这种截断）；\n" +
  "2) 英文/库名/命令名/技术术语原样保留（PowerShell、ADB、pptxgenjs、t-SNE），可保留大小写；\n" +
  "3) 不要用 URL、域名、文件名、路径、纯数字作为标签；\n" +
  "4) 覆盖主要话题/技术栈/任务类型/关键对象/故障对象；\n" +
  "5) 若与『已有标签』含义相同，必须复用原标签名并给更高 w；\n" +
  "6) brief 写给其他协作者看：说明这个会话负责什么模块/产出什么（形如「负责X，产出Y」），不要写成对话摘要。";

/** 解析失败时的修复提示（追加在 system 后面，重试一次） */
export const REPAIR_PROMPT =
  "\n上一次输出无法解析为 JSON。这一次只输出一个 JSON 对象，第一个字符必须是 {，最后一个字符必须是 }，不要任何其他文字。";

/** 把采样片段拼成一段紧凑文本（每轮一行） */
export function buildUserPayload({ existing, excerpts, totalNewRounds, sampled }) {
  const lines = [];
  if (existing.length) {
    lines.push("已有标签：" + existing.map((t) => `${t.n}(${t.w.toFixed(1)})`).join(" "));
  } else {
    lines.push("已有标签：无");
  }
  lines.push(`新增对话：共 ${totalNewRounds} 轮，抽样 ${sampled} 轮`);
  for (const e of excerpts) {
    const parts = [`问:${e.u}`];
    if (e.ah) parts.push(`答头:${e.ah}`);
    if (e.at) parts.push(`答尾:${e.at}`);
    lines.push(`#${e.i + 1} ` + parts.join(" | "));
  }
  return lines.join("\n");
}
