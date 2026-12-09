/**
 * 体验AI云原生实践案例（+30，每日一次）。
 *
 * 完成判定在 AI 云原生开发实践中心（aidevbp）自己手里：
 *   - 打开任意一个带「开始实践」按钮的实操案例详情页，停留超过 30 秒；
 *   - 点「开始实践」→ POST /api/v1/practices/{id}/start（这个才是完成信号）；
 *   - 实测成长中心几秒内就把任务翻成已完成，最多等 10 分钟。
 *
 * 案例从 /api/v1/practices 列表里挑，优先「码道基础」场景 + 预计云资源消耗「无」：
 * 这类案例是打开本地码道 IDE，不会在云上开资源，点了也不花钱。
 * 按日期轮换，避免每天都点同一个案例；轮到的案例要是没「开始实践」按钮，
 * 就按顺序试下一个，最多试 3 个。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getUserTasks } from "../api.mjs";
import { config } from "../config.mjs";
import { SETTLE_MINUTES, SETTLE_WAIT_MS, waitForResult } from "../wait.mjs";

export const meta = {
  id: "ai-practice",
  title: "体验AI云原生实践案例",
  bonus: 30,
  cycle: "DAILY",
  safe: false,
  note: "打开一个 AI 云原生实操案例停留 35 秒，再点「开始实践」",
  // 停留 35 秒 + 最多等 10 分钟结算，外层超时留余量
  timeoutMs: SETTLE_WAIT_MS + 180_000,
};

const BASE = "https://aidevbp.developer.huaweicloud.com";
const TARGET = "体验AI云原生实践案例";
const TASK_TAG = "ai_native_daily_case";
const DWELL_MS = 35_000;
const MAX_TRIES = 3;

const norm = (s) => (s || "").replace(/\s+/g, "");

/** 按 Asia/Shanghai 取 YYYY-MM-DD */
function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function findMission(missions, title) {
  const t = norm(title);
  return (
    missions.find((m) => m.tag === TASK_TAG) ||
    missions.find((m) => norm(m.title) === t) ||
    missions.find((m) => norm(m.title).includes(t))
  );
}

/**
 * 拉实操案例列表。接口必须跑在 aidevbp 页面上下文里（带 SSO Cookie），
 * 页面被跳到登录页时 fetch 会拿到 HTML，这里按「解析失败」处理。
 */
async function fetchPractices(tab) {
  const res = await tab.evaluate(async (base) => {
    const r = await fetch(`${base}/api/v1/practices?page=1&page_size=60&sort=latest`, { credentials: "include" });
    return { status: r.status, text: await r.text() };
  }, BASE);
  if (res.status === 401) return { error: "not-login" };
  let json = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    return { error: "案例列表接口返回的不是 JSON（可能被跳到登录页）" };
  }
  const items = json?.data?.items;
  if (!Array.isArray(items)) return { error: "案例列表接口返回结构异常" };
  return { items };
}

/**
 * 选今天要做的案例：只要带「实操」标签、预计消耗「无」的；优先码道基础（本地 IDE）。
 * 按日期轮换，同一天结果稳定；案例下架时索引自然前移，不会卡死在某个 id 上。
 */
export function pickPractice(items, day = today()) {
  const practice = (items || []).filter((p) => p?.id && (p.tags || []).includes("实操"));
  const free = practice.filter((p) => p.cost_estimate === "无");
  const preferred = free.filter((p) => p.scenario === "码道基础");
  const pool = (preferred.length ? preferred : free).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (!pool.length) return null;
  const dayNum = Math.floor(Date.parse(`${day}T00:00:00+08:00`) / 86400000);
  const start = dayNum % pool.length;
  // 返回轮换起点开始的整个候选序列，调用方按顺序试
  return pool.slice(start).concat(pool.slice(0, start));
}

/** 记录今天做了哪个案例，结果邮件在任务清单里显示 */
function savePractice({ id, title, url, startedAt }) {
  try {
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(
      join(config.dataDir, "ai-practice.json"),
      JSON.stringify({ date: today(), id, title, url, startedAt }, null, 2),
      "utf8",
    );
  } catch {
    /* 落盘失败不影响任务结果 */
  }
}

export async function run({ page, context, log }) {
  const before = await getUserTasks(page).catch(() => ({ missions: [] }));
  if (before.error === "not-login") return { status: "failed", detail: "登录态失效" };
  if (findMission(before.missions || [], TARGET)?.done) {
    return { status: "already", detail: "今日已完成" };
  }

  const tab = await context.newPage();
  let clickOk = false;
  let clickDetail = "";
  let chosen = null;

  try {
    await tab.goto(`${BASE}/practices`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    if (tab.url().includes("auth.huaweicloud.com")) {
      return { status: "failed", detail: "打开 AI 云原生实践中心时被跳转到登录页，登录态已失效" };
    }
    await tab.waitForTimeout(2500);

    const list = await fetchPractices(tab);
    if (list.error) {
      return { status: list.error === "not-login" ? "failed" : "pending", detail: list.error === "not-login" ? "登录态失效" : list.error };
    }
    const candidates = pickPractice(list.items);
    if (!candidates?.length) {
      return { status: "pending", detail: "实践广场里没找到免费的实操案例（可能已改版），今天未完成" };
    }

    let respBody = null;
    for (const p of candidates.slice(0, MAX_TRIES)) {
      await tab.goto(`${BASE}/practices/${p.id}`, { waitUntil: "domcontentloaded", timeout: 90_000 });

      const btn = tab.locator("button.start-button", { hasText: "开始实践" }).first();
      // 详情内容是前端异步渲染的，等按钮出来再算浏览时间
      const visible = await btn
        .waitFor({ state: "visible", timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      if (!visible) {
        log?.(`案例《${p.title}》没有「开始实践」按钮，换下一个`);
        continue;
      }

      chosen = p;
      // 平台要求浏览超过 30 秒；这里留 5 秒余量，顺手滚一下页面
      log?.(`打开案例《${p.title}》，停留 ${Math.round(DWELL_MS / 1000)} 秒`);
      await tab.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 3)).catch(() => {});
      await tab.waitForTimeout(DWELL_MS / 2);
      await tab.evaluate(() => window.scrollBy(0, 400)).catch(() => {});
      await tab.waitForTimeout(DWELL_MS / 2);

      const waiting = tab
        .waitForResponse(
          (res) => res.url().includes(`/api/v1/practices/${p.id}/start`) && res.request().method() === "POST",
          { timeout: 20_000 },
        )
        .catch(() => null);

      await btn.click({ timeout: 15_000 }).catch((e) => log?.(`点击「开始实践」失败：${String(e).slice(0, 120)}`));
      const resp = await waiting;
      if (!resp) {
        clickDetail = "点击了「开始实践」，但没捕获到开始请求";
        continue;
      }

      const status = resp.status();
      respBody = await resp.json().catch(() => null);
      if (status === 401 || respBody?.code === 10001) {
        return { status: "failed", detail: "登录态失效（开始实践接口返回 401）" };
      }
      if (status >= 200 && status < 300 && respBody?.code === "OK") {
        clickOk = true;
        clickDetail = "已点击「开始实践」";
        savePractice({ id: p.id, title: p.title, url: `${BASE}/practices/${p.id}`, startedAt: new Date().toISOString() });
        break;
      }
      clickDetail = `「开始实践」接口返回异常（${status} ${respBody?.code || ""} ${respBody?.message || ""}）`.trim();
      log?.(clickDetail);
    }

    if (!chosen) {
      return { status: "pending", detail: `试了 ${Math.min(MAX_TRIES, candidates.length)} 个案例都找不到「开始实践」入口（可能已改版），今天未完成` };
    }
  } catch (e) {
    // 这是可选的加分任务，页面异常不应把当天签到结果带成失败
    return { status: "pending", detail: `AI 云原生实践中心执行异常：${String(e).slice(0, 120)}` };
  } finally {
    await tab.close().catch(() => {});
  }

  // 回查成长中心任务状态：一般几秒就翻转，最多等 10 分钟
  const settled = await waitForResult({
    page,
    log,
    label: "AI 云原生实践案例",
    timeoutMs: SETTLE_WAIT_MS,
    check: async () => {
      const after = await getUserTasks(page).catch(() => ({ missions: [] }));
      if (after.error === "not-login") return { done: false, error: "not-login" };
      return { done: Boolean(findMission(after.missions || [], TARGET)?.done) };
    },
  });

  if (settled.ok) {
    log?.("任务已标记完成，+30 分");
    return { status: "signed", detail: `已浏览《${chosen.title}》并点击「开始实践」，+${meta.bonus} 分到账` };
  }

  if (settled.last?.error === "not-login") {
    return { status: "failed", detail: "登录态失效（任务状态查询未登录）" };
  }

  if (clickOk) {
    return {
      status: "delayed",
      detail: `已浏览《${chosen.title}》并点击「开始实践」，但 ${SETTLE_MINUTES} 分钟内任务状态还没变成已完成；分数只会晚到，不用重复操作`,
    };
  }

  return {
    status: "pending",
    detail: `${clickDetail || "没能在案例页完成点击"}，${SETTLE_MINUTES} 分钟内任务也未完成`,
  };
}
