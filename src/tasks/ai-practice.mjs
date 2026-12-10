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
 *
 * 实践中心偶尔会整体 504（nginx 网关超时）：列表或详情接口拿不到数据时，
 * 按钮要么不渲染、要么是灰的，点了也不会发 /start。这种情况要快速跳过并
 * 在结果里说清是「接口 504」，而不是含糊地写「点击了但没捕获到请求」。
 * 每次尝试都会落盘到 data/ai-practice-debug.json，方便第二天排查。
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
/** 点了但没捕获到 /start 时，最多再确认 1 分钟，不白等 10 分钟 */
const CLICK_CONFIRM_MS = 60_000;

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
 * 在 aidevbp 页面上下文里 GET 一个接口，返回解析后的 JSON。
 * 5xx / 空响应 / HTML 网关页都算失败；重试 2 次，仍然失败就把状态码带回去。
 */
async function fetchJson(tab, url, { retries = 2 } = {}) {
  let last = { status: 0 };
  for (let i = 0; i <= retries; i += 1) {
    const res = await tab.evaluate(async (u) => {
      try {
        const r = await fetch(u, { credentials: "include" });
        return { status: r.status, text: await r.text() };
      } catch (e) {
        return { status: 0, text: String(e) };
      }
    }, url);
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      /* 504 网关页是 HTML，按失败处理 */
    }
    if (res.status >= 200 && res.status < 300 && json?.code === "OK") {
      return { ok: true, status: res.status, json };
    }
    // 401 / code=10001 是未登录，重试也没用，直接带回去
    if (res.status === 401 || json?.code === 10001) {
      return { ok: false, status: res.status, json, notLogin: true };
    }
    last = { status: res.status, json };
    if (i < retries) await tab.waitForTimeout(1500 * (i + 1));
  }
  return { ok: false, status: last.status, json: last.json, transient: last.status === 0 || last.status >= 500 };
}

/** 拉实操案例列表 */
async function fetchPractices(tab) {
  const r = await fetchJson(tab, `${BASE}/api/v1/practices?page=1&page_size=60&sort=latest`);
  if (!r.ok) {
    if (r.notLogin) return { error: "not-login", status: r.status };
    return {
      error: r.status ? `案例列表接口 ${r.status}` : "案例列表接口请求失败",
      status: r.status,
      transient: r.transient,
    };
  }
  const items = r.json?.data?.items;
  if (!Array.isArray(items)) return { error: "案例列表接口返回结构异常", status: r.status, transient: true };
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

/** 每次尝试的明细：失败时用来回答「到底卡在哪一步」 */
function saveDebug(payload) {
  try {
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(
      join(config.dataDir, "ai-practice-debug.json"),
      JSON.stringify({ date: today(), at: new Date().toISOString(), ...payload }, null, 2),
      "utf8",
    );
  } catch {
    /* 忽略 */
  }
}

/** 尝试明细 → 一句能写进邮件的结果 */
function summarize(attempts, listError) {
  if (listError) return `${listError}，实践中心今天打不开`;
  // 只要有 5xx，就优先说平台异常，别被后面「没按钮」的尝试盖过去
  const gateway = attempts.find((a) => (a.stage === "detail" || a.stage === "start") && a.status >= 500);
  if (gateway) {
    return gateway.stage === "detail"
      ? `案例详情接口 ${gateway.status}（网关异常），页面没能打开`
      : `开始实践接口 ${gateway.status}（网关异常）`;
  }
  const last = attempts[attempts.length - 1];
  if (!last) return "没有找到可用的实操案例";
  if (last.stage === "detail") return `案例详情接口 ${last.status}（网关异常），页面没能打开`;
  if (last.stage === "disabled") return "开始实践按钮不可点（页面未就绪或未登录）";
  if (last.stage === "click") return last.error ? `点不到开始实践按钮（${last.error}）` : "点击后页面没有发出开始请求";
  if (last.stage === "start") return `开始实践接口 ${last.status}${last.code ? `（${last.code}）` : ""}`;
  if (last.stage === "no-button") return "案例页没有开始实践按钮";
  return "没能在案例页完成开始实践";
}

export async function run({ page, context, log }) {
  const before = await getUserTasks(page).catch(() => ({ missions: [] }));
  if (before.error === "not-login") return { status: "failed", detail: "登录态失效" };
  if (findMission(before.missions || [], TARGET)?.done) {
    return { status: "already", detail: "今日已完成" };
  }

  const tab = await context.newPage();
  const attempts = [];
  let listError = null;
  let clickOk = false;
  let chosen = null;

  try {
    await tab.goto(`${BASE}/practices`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    if (tab.url().includes("auth.huaweicloud.com")) {
      return { status: "failed", detail: "打开 AI 云原生实践中心时被跳转到登录页，登录态已失效" };
    }
    await tab.waitForTimeout(2500);

    const list = await fetchPractices(tab);
    if (list.error) {
      if (list.error === "not-login") {
        saveDebug({ stage: "list", status: list.status, error: "not-login", attempts });
        return { status: "failed", detail: "登录态失效（实践中心未登录）" };
      }
      listError = list.error;
      saveDebug({ stage: "list", status: list.status, error: list.error, attempts });
      log?.(`${list.error}，实践中心今天打不开`);
      return { status: "pending", detail: `${list.error}，实践中心今天打不开；明天会重试` };
    }
    const candidates = pickPractice(list.items);
    if (!candidates?.length) {
      saveDebug({ stage: "pick", attempts });
      return { status: "pending", detail: "实践广场里没找到免费的实操案例（可能已改版），今天未完成" };
    }

    for (const p of candidates.slice(0, MAX_TRIES)) {
      // 详情接口在 goto 时发出，先挂监听再导航，避免响应早于监听
      const detailWait = tab
        .waitForResponse((res) => res.url().split("?")[0] === `${BASE}/api/v1/practices/${p.id}`, { timeout: 15_000 })
        .catch(() => null);

      await tab.goto(`${BASE}/practices/${p.id}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      const detailResp = await detailWait;

      if (detailResp) {
        const ds = detailResp.status();
        const dj = await detailResp.json().catch(() => null);
        if (ds === 401 || dj?.code === 10001) {
          saveDebug({ stage: "detail", status: ds, error: "not-login", attempts });
          return { status: "failed", detail: "登录态失效（案例详情未登录）" };
        }
        if (ds !== 200 || dj?.code !== "OK") {
          attempts.push({ id: p.id, title: p.title, stage: "detail", status: ds });
          log?.(`案例《${p.title}》详情接口返回 ${ds}，换下一个`);
          continue;
        }
      }

      const btn = tab.locator("button.start-button", { hasText: "开始实践" }).first();
      // 详情内容是前端异步渲染的，等按钮出来再算浏览时间
      const visible = await btn
        .waitFor({ state: "visible", timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      if (!visible) {
        attempts.push({ id: p.id, title: p.title, stage: "no-button" });
        log?.(`案例《${p.title}》没有「开始实践」按钮，换下一个`);
        continue;
      }

      const disabled = await btn
        .evaluate((el) => el.disabled === true || el.getAttribute("aria-disabled") === "true")
        .catch(() => true);
      if (disabled) {
        attempts.push({ id: p.id, title: p.title, stage: "disabled" });
        log?.(`案例《${p.title}》的开始实践按钮不可点，换下一个`);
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

      let clickError = null;
      await btn.click({ timeout: 15_000 }).catch((e) => {
        clickError = String(e).replace(/\s+/g, " ").slice(0, 120);
        log?.(`点击「开始实践」失败：${clickError}`);
      });
      const resp = await waiting;

      if (!resp) {
        attempts.push({
          id: p.id,
          title: p.title,
          stage: "click",
          status: clickError ? "click-error" : "no-request",
          error: clickError || null,
        });
        // 响应没捕获不等于没完成，快速确认一次
        const after = await getUserTasks(page).catch(() => ({ missions: [] }));
        if (findMission(after.missions || [], TARGET)?.done) {
          clickOk = true;
          savePractice({ id: p.id, title: p.title, url: `${BASE}/practices/${p.id}`, startedAt: new Date().toISOString() });
          break;
        }
        continue;
      }

      const status = resp.status();
      const respBody = await resp.json().catch(() => null);
      if (status === 401 || respBody?.code === 10001) {
        saveDebug({ stage: "start", status, attempts });
        return { status: "failed", detail: "登录态失效（开始实践接口返回 401）" };
      }
      if (status >= 200 && status < 300 && respBody?.code === "OK") {
        clickOk = true;
        savePractice({ id: p.id, title: p.title, url: `${BASE}/practices/${p.id}`, startedAt: new Date().toISOString() });
        break;
      }
      attempts.push({
        id: p.id,
        title: p.title,
        stage: "start",
        status,
        code: respBody?.code || null,
        message: respBody?.message || null,
      });
      log?.(`案例《${p.title}》开始实践接口返回 ${status}，换下一个`);
    }

    saveDebug({ clickOk, chosen: chosen && { id: chosen.id, title: chosen.title }, attempts, listError });
  } catch (e) {
    saveDebug({ clickOk, chosen: chosen && { id: chosen.id, title: chosen.title }, attempts, listError, error: String(e).slice(0, 200) });
    // 这是可选的加分任务，页面异常不应把当天签到结果带成失败
    return { status: "pending", detail: `AI 云原生实践中心执行异常：${String(e).slice(0, 120)}` };
  } finally {
    await tab.close().catch(() => {});
  }

  if (!chosen) {
    return { status: "pending", detail: `${summarize(attempts, listError)}；今天未完成` };
  }

  // 有点击动作时，才值得再等结算；没点成就别等 10 分钟
  const settled = await waitForResult({
    page,
    log,
    label: "AI 云原生实践案例",
    timeoutMs: clickOk ? SETTLE_WAIT_MS : CLICK_CONFIRM_MS,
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
    detail: `${summarize(attempts, listError)}（试了 ${attempts.length} 个案例），今天未完成`,
  };
}
