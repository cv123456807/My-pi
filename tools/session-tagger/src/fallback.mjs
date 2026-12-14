/**
 * 兜底层：模型不可用时的本地关键词标签
 *
 * 目的：标签系统永远有产出，绝不因为网络/额度失败而空转。
 * 做法：ASCII 技术词 + 中文 2-4 字高频片段，去停用词后取 top N。
 * 成本：0 token。
 */
import { CONFIG } from "./config.mjs";

const STOP_CHARS = /[的了是在和我你他她它这那个吗呢吧啊把被给就都也还又很更最]/;
const BAD_SHAPE = /^(https?|www|\.|\/)|\/|\.(com|cn|org|net|jsonl|json|txt|md|js|ts)$|^\d+$/i;

/** 看起来像噪声的标签：半个词、URL、文件名、含停用虚词的片段 */
const isNoise = (word) => {
  if (BAD_SHAPE.test(word)) return true;
  if (/^[\u4e00-\u9fa5]+$/.test(word) && STOP_CHARS.test(word)) return true;
  if (/^[\u4e00-\u9fa5]+$/.test(word) && word.length < 2) return true;
  return false;
};

const STOP = new Set([
  "这个", "那个", "可以", "就是", "什么", "没有", "一个", "因为", "所以", "但是", "如果", "然后", "现在",
  "已经", "还是", "这样", "那样", "我们", "你们", "他们", "自己", "需要", "应该", "不是", "可能", "比较",
  "一下", "进行", "通过", "关于", "有些", "这些", "那些", "以及", "并且", "或者", "而且", "的话", "时候",
  "问题", "内容", "东西", "怎么", "如何", "为什么", "然后", "这里", "那里", "上面", "下面", "之后", "之前",
  "the", "and", "for", "with", "that", "this", "you", "are", "was", "not", "but", "can", "will", "from",
]);

/** 从抽样文本里抽词 */
export function localTags(texts, max = CONFIG.fallback.maxTags) {
  const freq = new Map();
  const bump = (k, w) => freq.set(k, (freq.get(k) || 0) + w);

  for (const text of texts) {
    const s = String(text || "");
    // ASCII 技术词：pi / bash / api / typescript / .jsonl / 路径段
    for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.+-]{2,24}/g)) {
      const w = m[0].toLowerCase().replace(/[.+-]+$/, "");
      if (w.length < 3 || STOP.has(w)) continue;
      bump(w, 1.6); // 技术词权重更高
    }
    // 中文 2-4 字片段
    const zh = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
    for (const seg of zh) {
      for (let len = 2; len <= 4; len++) {
        for (let i = 0; i + len <= seg.length; i++) {
          const g = seg.slice(i, i + len);
          if (STOP.has(g)) continue;
          bump(g, len === 2 ? 0.6 : len === 3 ? 0.9 : 1.1);
        }
      }
    }
  }

  return [...freq.entries()]
    .filter(([word, c]) => c >= 1 && !STOP.has(word) && !isNoise(word))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    // 去重：被更高分片段包含的短语丢掉
    .reduce((acc, [word, score]) => {
      if (acc.some((a) => a.n.includes(word) || word.includes(a.n))) return acc;
      acc.push({ n: word, w: Math.min(1, 0.45 + score / 10) });
      return acc;
    }, [])
    .slice(0, max);
}
