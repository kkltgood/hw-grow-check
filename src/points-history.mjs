/**
 * 积分历史。每天签到时记一条 {date, points}，用于邮件里的 7 天曲线。
 *
 * 为什么要单独存：state.json 每天被覆盖，只保留当天；想看变化趋势必须自己攒。
 * 文件放 data/points-history.json，按日期升序，最多保留 120 天。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "points-history.json";
const KEEP_DAYS = 120;

export function historyPath(dataDir) {
  return join(dataDir, FILE);
}

export function readHistory(dataDir) {
  const p = historyPath(dataDir);
  if (!existsSync(p)) return [];
  try {
    const j = JSON.parse(readFileSync(p, "utf8"));
    if (!Array.isArray(j)) return [];
    return j
      .filter((r) => r && typeof r.date === "string" && Number.isFinite(Number(r.points)))
      .map((r) => ({ date: r.date, points: Number(r.points) }))
      .sort((a, b) => a.date.localeCompare(b.date));
  } catch {
    return [];
  }
}

/** 写入/更新某一天的积分；同一天跑多次只留最后一次 */
export function recordPoints(dataDir, date, points) {
  if (!Number.isFinite(Number(points))) return readHistory(dataDir);
  const list = readHistory(dataDir).filter((r) => r.date !== date);
  list.push({ date, points: Number(points) });
  list.sort((a, b) => a.date.localeCompare(b.date));
  const kept = list.slice(-KEEP_DAYS);
  try {
    writeFileSync(historyPath(dataDir), JSON.stringify(kept, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error(`[points] 写历史失败：${String(e).slice(0, 120)}`);
  }
  return kept;
}

/**
 * 实测日增：拿历史里的两次记录算「一天大概能挣多少」。
 *
 * 为什么不直接用今天这一个数：单日会被周任务、补签、平台补结算带偏
 * （周一多 50、漏签那天为 0），所以取相邻两天的增量、跨日按天数摊平，
 * 再取中位数——中位数不怕一两个异常点，均值会。
 *
 * @param {Array<{date:string, points:number}>} list 升序历史
 * @param {number} [days] 只看最近这么多天的记录
 * @returns {number|null} 样本不足 3 段时返回 null，交给调用方退回默认值
 */
export function measuredDailyRate(list, days = 14) {
  const rows = (list || []).slice(-(Math.max(2, days) + 1));
  const gaps = [];
  for (let i = 1; i < rows.length; i += 1) {
    const span = (Date.parse(rows[i].date) - Date.parse(rows[i - 1].date)) / 86400000;
    const gain = Number(rows[i].points) - Number(rows[i - 1].points);
    // 跨太久（中间漏记好几天）或者积分倒退（跨年清零）的区间不能当速率用
    if (!Number.isFinite(span) || span < 1 || span > 7 || !Number.isFinite(gain) || gain < 0) continue;
    gaps.push(gain / span);
  }
  if (gaps.length < 3) return null;
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const med = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return Math.max(0, Math.round(med));
}

/**
 * 取最近 n 天的序列（含没记录的日子，points 为 null），用于画断点曲线。
 *
 * 窗口开头几天如果没记录（周末不跑、漏跑），不能直接空着——积分是累计值，
 * 那些天等于前一天的点数。历史里有窗口之前的记录时，把它挂在第一项上（carry），
 * 交给画图逻辑在最左边补一段平线；否则窗口前 7 天都在空着，看起来像数据丢了。
 */
export function recentSeries(dataDir, days = 7, endDate = new Date()) {
  const history = readHistory(dataDir);
  const map = new Map(history.map((r) => [r.date, r.points]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(endDate.getTime() - i * 86400000);
    const key = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(d);
    out.push({ date: key, md: key.slice(5), points: map.has(key) ? map.get(key) : null });
  }
  if (out.length && out[0].points == null) {
    const prior = history.filter((r) => r.date < out[0].date).slice(-1)[0];
    if (prior) out[0].carry = prior.points;
  }
  return out;
}
