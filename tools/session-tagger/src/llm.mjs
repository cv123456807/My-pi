/**
 * 模型调用层：直连 OpenAI 兼容端点，不走 agent 循环
 *
 * 为什么不用 `pi -p`：
 *   pi 的一次 print 请求自带 ~3k token 系统提示 + 工具声明，
 *   而这里只需要 ~800 token 的裸请求，成本差 4-5 倍。
 *
 * 复用 pi 自己的配置：
 *   ~/.pi/agent/models-store.json  -> baseUrl / 模型名 / 单价
 *   ~/.pi/agent/auth.json          -> API Key
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR, CONFIG } from "./config.mjs";

let cached = null;

/** 解析 provider 配置（只读一次，Key 绝不外泄到日志） */
export function resolveEndpoint() {
  if (cached) return cached;
  const { provider, id } = CONFIG.model;

  const store = JSON.parse(readFileSync(join(AGENT_DIR, "models-store.json"), "utf8"));
  const models = store?.[provider]?.models || [];
  const model = models.find((m) => m.id === id) || models[0];
  if (!model) throw new Error(`models-store.json 里找不到 ${provider}/${id}`);

  const auth = JSON.parse(readFileSync(join(AGENT_DIR, "auth.json"), "utf8"));
  const key = auth?.[provider]?.key || process.env[`${provider.toUpperCase()}_API_KEY`];
  if (!key) throw new Error(`auth.json 里没有 ${provider} 的 key`);

  const base = String(model.baseUrl || "").replace(/\/+$/, "");
  cached = {
    model: model.id,
    key,
    // 优先 /v1/chat/completions，失败再退回 /chat/completions
    urls: base.endsWith("/v1") ? [`${base}/chat/completions`] : [`${base}/v1/chat/completions`, `${base}/chat/completions`],
    cost: model.cost || { input: 0, output: 0 },
  };
  return cached;
}

const stripFences = (s) => s.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();

/** 从模型输出里抠出第一个 JSON 对象 */
export function parseJsonLoose(text) {
  if (!text) return null;
  const s = stripFences(text);
  const start = s.indexOf("{");
  if (start < 0) return null;
  for (let end = s.length; end > start; end--) {
    const chunk = s.slice(start, end);
    if (!chunk.trimEnd().endsWith("}")) continue;
    try { return JSON.parse(chunk); } catch { /* 继续缩 */ }
  }
  return null;
}

/**
 * 调用模型，返回 { ok, content, usage, cost, error }
 * 永不抛出：调用方按 ok 分支处理（日志/兜底）
 */
export async function callLLM({ system, user }) {
  const { urls, key, model, cost } = resolveEndpoint();
  const cfg = CONFIG.llm;
  let lastError = "";

  for (let attempt = 0; attempt <= (cfg.retries || 0); attempt++) {
    for (const url of urls) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), cfg.timeoutMs);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          signal: ac.signal,
          body: JSON.stringify({
            model,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            max_tokens: cfg.maxTokens,
            temperature: cfg.temperature,
            response_format: { type: "json_object" },
            stream: false,
          }),
        });
        if (!res.ok) {
          lastError = `${res.status} ${(await res.text()).slice(0, 200)}`;
          continue; // 换下一个 URL
        }
        const data = await res.json();
        const usage = data.usage || {};
        const tokensIn = usage.prompt_tokens || 0;
        const tokensOut = usage.completion_tokens || 0;
        return {
          ok: true,
          model,
          content: data.choices?.[0]?.message?.content || "",
          usage: { input: tokensIn, output: tokensOut },
          cost: (tokensIn * (cost.input || 0) + tokensOut * (cost.output || 0)) / 1e6,
        };
      } catch (err) {
        lastError = String((err && err.message) || err);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { ok: false, error: lastError || "unknown", model };
}
