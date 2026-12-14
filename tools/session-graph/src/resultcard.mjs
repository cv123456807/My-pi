/**
 * 结果卡解析（子 pi → 父节点回写协议）
 *
 * 边界：纯字符串处理，不读文件、不调模型、不依赖任何 runtime。
 * 单独成模块的原因：
 *   1) 这是「1. 子 pi 结束自动回写父摘要」的准确率核心，必须能单测；
 *   2) 精确率优先——宁可「没找到」，也不要把文档里的模板当成真结果；
 *      假结果会一路污染父节点摘要和 Σ 面板，比没有结果更糟。
 *
 * 误报防线：
 *   - 代码围栏（``` / ~~~）里的示例不算：README、任务卡模板都写在围栏里；
 *   - 占位符（`...`、`一句话结论`、`完成 / 部分完成 / 未完成`）一律视为空；
 *   - 至少一个字段有实义内容，才算 found。
 */

const PLACEHOLDER = /^(?:\.{2,}|…+|-+|—+|待补充|待填写|TBD|todo|[\s/|，,、]*|一句话结论|无\s*\/\s*\.{3}|完成\s*\/\s*部分完成\s*\/\s*未完成|状态|摘要|改动文件|验证方式|遗留问题)$/i;

const STATUS_WORD = /^(完成|部分完成|未完成|失败|阻塞|已完成|success|done|partial|blocked|reported|ok|fail)$/i;

export function stripFences(src) {
  return String(src || "").replace(/```[\s\S]*?```/g, "\n").replace(/~~~[\s\S]*?~~~/g, "\n");
}

/** 「完成 / 部分完成 / 未完成」这类多选模板：每一段都只是状态词 */
export function templateAlternatives(s) {
  const parts = String(s).split(/\s*[/|]\s*/);
  return parts.length >= 2 && parts.every((p) => STATUS_WORD.test(p.trim()));
}

export function realValue(v) {
  const s = String(v || "").trim();
  if (!s) return false;
  if (s.length > 200) return true;
  if (PLACEHOLDER.test(s)) return false;
  if (templateAlternatives(s)) return false;
  return true;
}

export const emptyResult = () => ({
  found: false, status: "unknown", statusRaw: "",
  summary: "", files: "", verification: "", issues: "", raw: "",
});

/**
 * @param {string} text 会话尾部文本 / 最后一条助手正文
 * @returns {{found:boolean,status:string,statusRaw:string,summary:string,files:string,verification:string,issues:string,raw:string}}
 */
export function extractResultCard(text) {
  const src = stripFences(text);
  const heading = src.match(/^[ \t]{0,8}#{1,4}[ \t]*结果卡[ \t]*$/im);
  const inline = src.match(/(^|[\s。；;])结果卡\s*[：:]/i);
  const at = heading ? heading.index : (inline ? inline.index + (inline[1] || "").length : -1);
  const block = at >= 0 ? src.slice(at, at + 2000) : "";
  const scope = block || src;

  const field = (names) => {
    for (const name of names) {
      const m = scope.match(new RegExp(name + "\\s*[：:]\\s*([^\\n\\r]+)", "i"));
      if (m && realValue(m[1])) return m[1].trim();
    }
    return "";
  };

  const statusRaw = field(["状态", "完成状态", "结果"]);
  const summary = field(["摘要", "结论", "总结"]);
  const files = field(["改动文件", "修改文件", "变更文件"]);
  const verification = field(["验证方式", "验证", "测试"]);
  const issues = field(["遗留问题", "问题", "风险"]);

  // 有标题但字段全是占位符 → 这是模板，不是结果
  if (!(statusRaw || summary || files || verification || issues)) return emptyResult();

  const status = /未完成|失败|阻塞|blocked|fail/i.test(statusRaw) ? "blocked"
    : /部分|partial/i.test(statusRaw) ? "partial"
    : /完成|成功|done|ok/i.test(statusRaw) ? "done"
    : statusRaw ? "reported" : "unknown";

  return {
    found: true,
    status,
    statusRaw: statusRaw.slice(0, 60),
    summary: (summary || (block ? block.split("\n").map((s) => s.trim()).filter(Boolean).slice(1, 3).join(" ") : "")).slice(0, 300),
    files: files.slice(0, 400),
    verification: verification.slice(0, 300),
    issues: issues.slice(0, 300),
    raw: (block || src.slice(-800)).slice(0, 1600),
  };
}
