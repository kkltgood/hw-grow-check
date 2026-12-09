/**
 * 积分规划：到年底还能攒多少、这些分怎么换代金券最划算。
 *
 * 规则很简单但要算准两件事：
 *   1. 积分只按 10 分 = 1 元，所有面额的「单价」完全一样，所以目标不是挑哪档，
 *      而是把积分尽量凑满（凑不上的尾数只能作废）；
 *   2. 每档有年度上限 + 每天限兑 1 张，能用的面额组合是离散的，
 *      会出现「差几十分就掉一档」的悬崖（比如 4000 分能换两张 200 元券，
 *      3920 分就只能换 275 元）。
 */

const TZ = "Asia/Shanghai";
const DAY_MS = 86400000;

/** 按 Asia/Shanghai 取 YYYY-MM-DD */
function ymd(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * 兜底速率：纯自动化节奏（签到 10 + DevSpace 30 + AI 云原生实践 30 + 鸿蒙 10 + Star 30 = 110），
 * 每周 Star 再 50。只在「历史数据不够算实测」时用。
 */
export const DEFAULT_RATES = { dailyRate: 110, weeklyRate: 50 };

/**
 * 从今天算到本年 12-31 还能拿多少分。
 * 速率默认取兜底值，实际调用方一般传实测日增（见 points-history 的 measuredDailyRate）；
 * 也可用 GROW_PLAN_DAILY / GROW_PLAN_WEEKLY 强制覆盖。
 *
 * @param {number} current 当前积分
 * @param {{dailyRate?: number, weeklyRate?: number, now?: Date}} [opts]
 */
export function projectToYearEnd(
  current,
  { dailyRate = DEFAULT_RATES.dailyRate, weeklyRate = DEFAULT_RATES.weeklyRate, now = new Date() } = {},
) {
  const today = ymd(now);
  const year = today.slice(0, 4);
  const end = `${year}-12-31`;
  const startMs = Date.parse(`${today}T00:00:00+08:00`);
  const endMs = Date.parse(`${end}T00:00:00+08:00`);
  const days = Math.max(0, Math.round((endMs - startMs) / DAY_MS));

  // 本周的「每周 Star」已经跑过，只数今天之后的周一
  let weeks = 0;
  for (let t = startMs + DAY_MS; t <= endMs; t += DAY_MS) {
    if (new Date(t + 8 * 3600_000).getUTCDay() === 1) weeks += 1;
  }

  const gain = days * Math.max(0, dailyRate) + weeks * Math.max(0, weeklyRate);
  return { today, end, days, weeks, gain, projected: current + gain };
}

/**
 * 0/1 背包：在年度剩余额度和每天限兑的前提下，找出「用掉最多积分」的组合。
 * 由于 10 分 = 1 元，用掉最多积分就等于换到最多钱。
 *
 * @param {number} points 可用积分
 * @param {Array<{face:number, cost:number, remaining:number}>} tiers
 */
export function bestRedemption(points, tiers = []) {
  const budget = Math.max(0, Math.floor(points));
  const items = [];
  for (const t of tiers) {
    const n = Math.max(0, Math.min(Number(t.remaining) || 0, Math.floor(budget / t.cost)));
    for (let i = 0; i < n; i += 1) items.push(t);
  }

  // 同样能凑满时优先用大面额：兑换次数少、撞上「某档其实只剩 1 张」的概率也低
  items.sort((a, b) => b.face - a.face);

  const reach = new Uint8Array(budget + 1);
  const prev = new Int32Array(budget + 1).fill(-1);
  const pick = new Int32Array(budget + 1).fill(-1);
  reach[0] = 1;
  for (let i = 0; i < items.length; i += 1) {
    const cost = items[i].cost;
    for (let v = budget; v >= cost; v -= 1) {
      if (!reach[v] && reach[v - cost]) {
        reach[v] = 1;
        prev[v] = v - cost;
        pick[v] = i;
      }
    }
  }

  let used = budget;
  while (used > 0 && !reach[used]) used -= 1;

  const counts = new Map();
  for (let v = used; v > 0; ) {
    const item = items[pick[v]];
    counts.set(item.face, (counts.get(item.face) || 0) + 1);
    v = prev[v];
  }

  const list = [...counts.entries()]
    .map(([face, count]) => ({ face, count }))
    .sort((a, b) => b.face - a.face);

  return { used, value: used / 10, leftover: budget - used, items: list };
}

/** 「200元×2 + 5元×1」这种给人看的说法 */
export function formatCombo(items = []) {
  return items.map((i) => `${i.face}元×${i.count}`).join(" + ");
}

/**
 * 年度额度能吃下多少钱：Σ(今年还剩 × 面额)。
 *
 * 积分 10 分 = 1 元，所以「额度上限」就是兑换的天花板——分攒得再多，
 * 各档年度上限用完了也换不出来，多出来的分年内只能作废。
 */
export function quotaValue(tiers = []) {
  return tiers.reduce((sum, t) => sum + Math.max(0, Number(t.remaining) || 0) * (Number(t.face) || 0), 0);
}

/** 兑满所有额度需要的积分（10 分 = 1 元） */
export function quotaPoints(tiers = []) {
  return quotaValue(tiers) * 10;
}
