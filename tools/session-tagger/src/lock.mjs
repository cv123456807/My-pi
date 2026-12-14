/**
 * 会话级文件锁：快通道（意图）与慢通道（结果/标签）都会写同一份状态，
 * 必须串行化，否则后写的会覆盖先写的字段（典型的 lost update）。
 */
import { writeFile, unlink, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STALE_MS = 60_000; // 进程被杀留下的僵尸锁，60s 后自动清理

/**
 * @param {string} lockPath
 * @param {{waitMs?:number, pollMs?:number}} opts  waitMs=0 表示拿不到就放弃
 * @param {() => Promise<any>} fn
 * @returns {Promise<any>} 拿不到锁时返回 { busy: true }
 */
export async function withLock(lockPath, opts, fn) {
  await mkdir(dirname(lockPath), { recursive: true });
  const waitMs = opts?.waitMs ?? 0;
  const pollMs = opts?.pollMs ?? 50;
  const deadline = Date.now() + waitMs;

  for (;;) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: "wx" });
      break;
    } catch {
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > STALE_MS) {
          await unlink(lockPath);
          continue;
        }
      } catch {
        continue; // 锁刚被释放，重试
      }
      if (Date.now() >= deadline) return { busy: true };
      await sleep(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      await unlink(lockPath);
    } catch {}
  }
}
