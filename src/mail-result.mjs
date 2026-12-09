#!/usr/bin/env node
/**
 * 把「本次跑完的结果」发成一封邮件。
 *
 * 为什么单独一个脚本：签到成功时 cli.mjs 走的是 notify()（只推 webhook，不发邮件），
 * 而定时任务需要「每次都有结论」。失败那封由 cli.mjs 的 alert 链路负责，
 * 但那样会出现「登录失效发一封 + 补登成功又发一封」，所以 daily.sh 里用
 * GROW_QUIET_MAIL 让 cli 闭嘴，最后由这里统一发唯一的一封。
 *
 * 版式对齐新站 grow.developer.huaweicloud.com：白底、近黑标题、浅灰卡片 + 细边框、
 * 积分用琥珀色；待领任务按「每日 / 每周 / 每月 / 一次性」分组，和官网任务清单一致。
 * 版式零件都在 src/mail-ui.mjs，日报共用同一套。
 *
 * 用法：
 *   node src/mail-result.mjs --ok
 *   node src/mail-result.mjs --fail --code 3 --reason "登录态失效"
 *   node src/mail-result.mjs --remind --reason "..."
 *   加 --dry 只打印不发送
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.mjs";
import { mailConfigured, sendMail } from "./mail.mjs";
import { measuredDailyRate, readHistory, recentSeries, recordPoints } from "./points-history.mjs";
import { renderPointsChart } from "./chart.mjs";
import { WAIT_MINUTES } from "./wait.mjs";
import { fetchPrizeQuotas } from "./prizes.mjs";
import { DEFAULT_RATES, bestRedemption, formatCombo, projectToYearEnd, quotaPoints, quotaValue } from "./plan.mjs";
import {
  T,
  band,
  bandPill,
  esc,
  notice,
  row,
  sectionLabel,
  shell,
  statCard,
  statPair,
  tasksBlock,
} from "./mail-ui.mjs";

const TZ = "Asia/Shanghai";
/**
 * 补跑命令只写相对路径，不带任何本机目录。
 * 邮件本身是私信，但结果会被截图放进 docs/mail-preview（公开仓库），
 * 之前就因此把 /Users/<用户名>/code/华为云 这样的本地路径带出去了。
 * 收件人就是仓库主人，知道目录在哪；需要绝对路径时用 GROW_DAILY_CMD /
 * GROW_RETRY_CMD 覆盖即可。
 */
const DAILY_CMD = process.env.GROW_DAILY_CMD || "bash scripts/daily.sh";
/** 只补签到：登录态还在时用这条，不用再扫一次码 */
const RETRY_CMD = process.env.GROW_RETRY_CMD || "GROW_TASKS=checkin node src/cli.mjs run";
const args = process.argv.slice(2);
const OK = args.includes("--ok");
const REMIND = args.includes("--remind");
const DRY = args.includes("--dry");
const pick = (flag) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : "");
const CODE = pick("--code");
const REASON = pick("--reason");

/**
 * 发件人显示名跟着结果走：成功 / 提醒 / 告警。
 * 以前统一叫「华为云签到告警」，签到成功也顶着一个告警的发件人，很容易误判。
 */
const FROM_NAME = REMIND ? "华为云签到提醒" : OK ? "华为云签到成功" : "华为云签到告警";

const now = new Date();
const day = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(now);
const md = day.slice(5); // 11-23
const hhmm = new Intl.DateTimeFormat("zh-CN", {
  timeZone: TZ,
  hour12: false,
  hour: "2-digit",
  minute: "2-digit",
}).format(now);
const weekday = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, weekday: "long" }).format(now);

/** 每日定时任务的执行时刻，只用于邮件文案；改定时任务时同步这里（或设 GROW_RUN_AT） */
const RUN_AT = process.env.GROW_RUN_AT || "09:15";

/**
 * 平台库存低于这个数就算「告急」，表格里标琥珀色。
 * 平时库存是几百张、看一眼没信息量；只有真掉下来才值得占一块颜色，
 * 所以阈值别调高，否则每封邮件都在喊狼来了。
 */
const STOCK_ALERT = Number(process.env.GROW_STOCK_ALERT) || 5;

/**
 * 把 YYYY-MM-DD 往前推 n 天，返回 MM-DD。
 * 兑换建议里的起始日靠它算：几张券就得从清零日倒推几天，
 * 这样文案里不需要出现任何具体年份。
 */
function mdAdd(dateStr, days) {
  const t = Date.parse(`${dateStr}T00:00:00+08:00`) + days * 86400000;
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, month: "2-digit", day: "2-digit" }).format(new Date(t));
}

function readState() {
  try {
    return existsSync(config.stateFile) ? JSON.parse(readFileSync(config.stateFile, "utf8")) : {};
  } catch {
    return {};
  }
}

/**
 * Star 任务的池子进度：读 star-runner 落盘的 stats，在任务清单那一行显示
 * 「已 Star 数 / 仓库总数」。任务清单里没有 tag，按标题匹配；读不到就不显示。
 */
const STAR_PROGRESS = [
  { title: "Star一个鸿蒙案例代码仓", file: "star-case.json" },
  { title: "每周Star一个Agent开发实践中心代码仓", file: "star-weekly.json" },
];

const normTitle = (v) => String(v || "").replace(/\s+/g, "");

function readStarStats(file) {
  try {
    const p = join(config.dataDir, file);
    if (!existsSync(p)) return null;
    const st = JSON.parse(readFileSync(p, "utf8")).stats;
    const poolSize = Number(st?.poolSize);
    if (!Number.isFinite(poolSize) || poolSize <= 0) return null;
    return { starred: Math.min(poolSize, Number(st.starred) || 0), poolSize };
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    const p = join(config.dataDir, file);
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

/**
 * 当天具体做了哪个案例 / 哪个仓库：任务清单那一行的标题下面补一行小字。
 * 只认「今天确实做过」的记录（日任务看当天、周任务看 7 天内），
 * 否则昨天的记录会一直挂在今天这封邮件上。
 */
function taskNote(title) {
  const t = normTitle(title);
  if (t.includes("AI云原生") && t.includes("实践案例")) {
    const c = readJson("ai-practice.json");
    return c?.date === day && c.title ? `案例：${c.title}` : "";
  }
  if (t.includes("浏览") && t.includes("鸿蒙")) {
    const c = readJson("harmony-case.json");
    return c?.date === day && c.title ? `案例：${c.title}` : "";
  }
  const star = STAR_PROGRESS.find((p) => t.includes(normTitle(p.title)));
  if (!star) return "";
  const last = readJson(star.file)?.last;
  if (!last?.repo) return "";
  const at = Date.parse(last.starredAt || "");
  const fresh =
    star.file === "star-case.json" ? last.period === day : Number.isFinite(at) && Date.now() - at < 7 * 86400000;
  return fresh ? `仓库：${String(last.repo).split("/").pop()}` : "";
}

function withStarProgress(items) {
  const pairs = STAR_PROGRESS.map((s) => ({ ...s, stats: readStarStats(s.file) })).filter((s) => s.stats);
  return items.map((m) => {
    const title = normTitle(m.title);
    const hit = pairs.find((p) => title.includes(normTitle(p.title)));
    const base = hit ? { ...m, progress: { done: hit.stats.starred, total: hit.stats.poolSize } } : m;
    const note = taskNote(m.title);
    return note ? { ...base, note } : base;
  });
}

const s = readState();
const todayState = s.date === day;
const checkin = todayState ? (s.results || []).find((r) => r.id === "checkin") : null;
/** Star 类任务（每日 / 每周）没自动完成时，在成功邮件里单独提醒 */
const starResults = todayState
  ? (s.results || []).filter((r) => r.id === "star" || r.id === "star-weekly")
  : [];
/** delayed：动作已做完、平台还没结算 —— 不是失败，只是分数晚到（Star / 鸿蒙 / DevSpace 都可能有） */
const delayedResults = todayState ? (s.results || []).filter((r) => r.status === "delayed") : [];
/** 真正没做成的（配置缺失、登录失效等），才需要人管 */
const starAttention = starResults.filter((r) => !["signed", "already", "delayed"].includes(r.status));
const delta = s.pointsBefore != null && s.pointsAfter != null ? s.pointsAfter - s.pointsBefore : null;
const pending = s.pending || [];
const pendingSum = pending.reduce((a, m) => a + (m.bonus || 0), 0);
/**
 * 全量任务清单（含已完成）。新跑法会写 s.tasks；老 state.json 只有 pending，
 * 那就退回「只列未完成」，展示上等价于以前的待领清单。
 */
const tasks = withStarProgress(
  Array.isArray(s.tasks) && s.tasks.length ? s.tasks : pending.map((m) => ({ ...m, done: false })),
);
/** 签到值多少分：优先取任务清单，读不到按 10 分，用于「0 / 10」这类文案 */
const signBonus = Number((tasks.find((m) => /签到/.test(m.title || "")) || {}).bonus) || 10;

/**
 * 官网任务清单变化：cli 每次运行会把任务列表和上次快照比对，差异写进 state。
 * 新增 / 调整分值 / 下线都要在邮件里说一声，免得任务改版了还以为自动化都覆盖了。
 */
const CYCLE_SHORT = { DAILY: "每日", WEEKLY: "每周", MONTHLY: "每月", LIMIT: "一次性", ONCE: "一次性", ONETIME: "一次性", ONE_TIME: "一次性" };
const cycleShort = (c) => CYCLE_SHORT[String(c || "").toUpperCase()] || "其他";
const taskUpdates = todayState ? s.taskUpdates : null;
const updateItems = taskUpdates
  ? [
      ...(taskUpdates.added || []).map((t) => ({ kind: "added", t })),
      ...(taskUpdates.changed || []).map((t) => ({ kind: "changed", t })),
      ...(taskUpdates.removed || []).map((t) => ({ kind: "removed", t })),
    ]
  : [];

function updateText({ kind, t }, html = false) {
  const title = html ? esc(t.title) : t.title;
  if (kind === "added") return `新增 ${title}（${cycleShort(t.cycle)}，+${t.bonus}）`;
  if (kind === "removed") return `下线 ${title}（原 ${cycleShort(t.cycle)} +${t.bonus}）`;
  const parts = (t.changes || []).map((c) => {
    if (c.field === "bonus") return `+${c.from} → +${c.to}`;
    if (c.field === "title") {
      const from = html ? esc(c.from) : c.from;
      const to = html ? esc(c.to) : c.to;
      return `改名「${from}」→「${to}」`;
    }
    return `${cycleShort(c.from)} → ${cycleShort(c.to)}`;
  });
  return `调整 ${title}：${parts.join("、")}`;
}

const updatePlain = updateItems.map((x) => updateText(x)).join("；");
const updateNote = updateItems.length
  ? notice(
      T.amber,
      `官网任务有更新（${updateItems.length} 项）`,
      `${updateItems.map((x) => `· ${updateText(x, true)}`).join("<br>")}
       <span style="display:block;margin-top:7px;color:${T.muted}">新增的任务不会自动执行；需要一起跑的话，补一条任务规则即可。</span>`,
      { bg: T.amberBg },
    )
  : "";

/**
 * 「今天加了多少分」不等于「该加的分都到了」：delayed 是动作做完、平台还没记账，
 * failed 是干脆没跑完。只要有一项没到账，头部就不能是绿色 —— 绿色会让人以为
 * 今天的分全齐了，实际等到晚上才发现少了一笔（12-07 就这么漏看了每周 Star 的 50 分）。
 */
const failedResults = todayState ? (s.results || []).filter((r) => r.status === "failed") : [];
const unsettledResults = [...failedResults, ...delayedResults];
const bonusOfTitle = (t) => Number((tasks.find((m) => m.title === t) || {}).bonus) || 0;
const unsettledPts = unsettledResults.reduce((a, r) => a + bonusOfTitle(r.title), 0);
/** 标题对不上就推不出分值，宁可不写「约 +0 分」 */
const unsettledHint = unsettledPts > 0 ? `（约 +${unsettledPts} 分）` : "";

const detail = checkin?.detail || (todayState ? "已签到" : "已完成（未见今日记录）");
const streak = Number(checkin?.streak || (detail.match(/连续\s*(\d+)\s*天/) || [])[1] || 0);
const perDay = Number((detail.match(/\+(\d+)/) || [])[1] || 0);

const brand = `${md} · ${weekday}`;

/** 把 state.json 里的 ISO 时刻转成本地 HH:MM */
function hhmmAt(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}
const footerText = (nextLine) => `由本机定时任务自动生成 · ${hhmm}<br>${esc(nextLine)}`;

// ---------------------------------------------------------------- 内容

let subject;
let lines = [];
let html;
let chartPng = null;

if (REMIND) {
  const reason = REASON || "周末不在电脑前，无法扫码登录";
  subject = `📅 周末签到提醒 · ${md} · 请用手机补签`;

  lines = [
    `原因：${reason}`,
    `时间：${day} ${hhmm}（${weekday}）`,
    ...(updateItems.length ? [`官网任务有更新：${updatePlain}`] : []),
    `影响：今天没有签到，积分不会增加`,
    "处理：手机打开成长中心，登录后点签到（约 20 秒）",
  ];

  const body = `
    <div>
      ${statPair(
        statCard("今日积分", "0", "分", "这 10 分还没拿到", T.orange),
        statCard("待补积分", String(perDay || 10), "分", "补上就能续上连续"),
      )}
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:18px">
      ${row("日期", `${md} ${weekday}`)}
      ${row("会话状态", "已失效", "#B54708")}
    </table>
    ${notice(
      T.orange,
      "手机上补签（约 20 秒）",
      `1. 打开 <a href="https://grow.developer.huaweicloud.com/" style="color:${T.amber};text-decoration:none">grow.developer.huaweicloud.com</a><br>
       2. 没登录就先登录（账号密码 + 短信验证码，只需一次）<br>
       3. 在「每日签到」任务卡片上点「签到」`,
      { bg: T.orangeBg },
    )}
    ${updateNote}`;

  html = shell({
    band: band({
      tone: "warn",
      right: brand,
      title: "今天还没签到",
      subtitle: esc(reason),
      badge: bandPill("待补签"),
    }),
    body,
    footer: footerText(`工作日 ${RUN_AT} 自动运行，周末不弹扫码窗口`),
  });
} else if (OK) {
  /**
   * delta 是「今天全部任务」的总增量（签到 + Star + 鸿蒙 + DevSpace），
   * 签到本身只值 perDay（从 detail 的 +N 解析，兜底取任务清单里的分值）。
   * 以前直接拿 delta 当签到得分，会出现「签到成功 +80」但每日签到只 +10 的怪数字。
   */
  const signGained = checkin?.status === "signed" ? perDay || signBonus : 0;
  const gained = signGained > 0;
  const pts = s.pointsAfter ?? "?";

  // 先把今天的积分补记进历史（手动 / 单独调用本脚本时也能攒数据）
  if (s.pointsAfter != null) recordPoints(config.dataDir, day, s.pointsAfter);
  const series = recentSeries(config.dataDir, 7);
  const knownCount = series.filter((x) => x.points != null).length;
  // 少于两天数据就不画图，省掉一次浏览器启动
  chartPng = knownCount >= 2 ? await renderPointsChart(series).catch(() => null) : null;

  const chartBlock =
    chartPng && knownCount >= 2
      ? `<div style="margin-top:22px">
           ${sectionLabel("近 7 天积分", `共 ${knownCount} 天有记录`)}
           <div style="background:#fff;border:1px solid ${T.line};border-radius:12px;padding:10px 6px 4px">
             <img src="cid:points7" width="500" alt="近 7 天积分曲线"
                  style="display:block;width:100%;max-width:500px;height:auto;border:0" />
           </div>
           <div style="color:${T.faint};font-size:11px;margin-top:7px">
             空心灰点＝当天没有在本机签到，积分沿用前一日
           </div>
         </div>`
      : `<div style="margin-top:20px;background:${T.card};border:1px dashed ${T.line};border-radius:12px;
                     padding:14px 16px;color:${T.faint};font-size:12px;line-height:1.8">
           积分曲线需要至少两天的记录，今天这条已经存下了，明早开始显示趋势。
         </div>`;

  /**
   * 积分规划：到年底还能攒多少、怎么换代金券最划算。
   * 额度是实时问平台要的（只读），拿不到就整块不显示，不影响结果邮件。
   */
  let plan = null;
  try {
    const tiers = await fetchPrizeQuotas();
    if (tiers?.length && s.pointsAfter != null) {
      /**
       * 日增速率：优先用历史实测，历史不够才退回兜底值。
       * 写死 80 的问题是它只在「Star 池子还没刷完 + 任务没改版」时成立，
       * 而实测中位数会跟着实际到账一起变；环境变量仍可强制覆盖。
       */
      const measured = measuredDailyRate(readHistory(config.dataDir));
      const forced = Number(process.env.GROW_PLAN_DAILY) || 0;
      const dailyRate = forced || measured || DEFAULT_RATES.dailyRate;
      const weeklyRate = Number(process.env.GROW_PLAN_WEEKLY) || DEFAULT_RATES.weeklyRate;
      const proj = projectToYearEnd(s.pointsAfter, { dailyRate, weeklyRate });
      plan = {
        ...proj,
        dailyRate,
        weeklyRate,
        rateSource: forced ? "手动指定的" : measured ? "近 14 天实测的" : "默认节奏的",
        tiers,
        quota: quotaValue(tiers),
        quotaPts: quotaPoints(tiers),
        // 只给一个方案：按年底预计积分能凑出的最优组合
        redeem: bestRedemption(proj.projected, tiers),
      };
    }
  } catch {
    plan = null;
  }

  /**
   * 积分规划放在整封邮件最下面：先看今天签没签上，再看积分的长期安排。
   *
   * 只给一个建议（年底攒满后一次性换），规则说明放整块最后——「一单一张券」
   * 这类限制比数字更容易被忽略，得跟在表格后面提醒，不然换了券也用不出去。
   */
  const planBlock = plan
    ? (() => {
        const tiers = [...plan.tiers].sort((a, b) => a.face - b.face);
        const picked = new Map(plan.redeem.items.map((i) => [i.face, i.count]));
        const head = `padding:0 0 6px;color:${T.faint};font-size:11px;border-bottom:1px solid ${T.hair}`;
        const cell = (last) =>
          `padding:8px 0;font-size:12px${last ? "" : `;border-bottom:1px solid ${T.hair}`}`;

        const rows = tiers
          .map((t, i) => {
            const n = picked.get(t.face) || 0;
            const noStock = t.stock <= 0; // 官方没货（全站共享库存）
            const used = t.remaining <= 0; // 自己的年度额度用完了
            const tight = !noStock && t.stock <= STOCK_ALERT; // 库存告急
            const dim = noStock || used ? T.faint : T.body;
            const num = cell(i === tiers.length - 1);
            // 告急只标数字本身：整行变橙会让人以为这一档已经不能换了
            const stockStyle = noStock
              ? `color:${T.faint}`
              : tight
                ? `color:${T.amber};font-weight:700`
                : `color:${T.body}`;
            return `<tr>
              <td style="${num};color:${dim};text-align:left">${t.face} 元券</td>
              <td align="right" style="${num};color:${T.faint}">${t.cost}</td>
              <td align="right" style="${num};${stockStyle}">${noStock ? "无货" : `${t.stock} 张`}</td>
              <td align="right" style="${num};color:${dim}">${
                noStock ? "—" : used ? "已用满" : `${t.remaining} 张`
              }</td>
              <td align="right" style="${num};color:${n ? T.amber : T.faint};font-weight:${n ? 700 : 400}">${n ? `${n} 张` : "—"}</td>
            </tr>`;
          })
          .join("");

        /**
         * 三条规则是平台通用条款（跟账号无关），写成常量；
         * 只有「清零日期」「尾数」「分几天兑」是从实时数据里推的。
         * 这里不要写具体金额的例子——「200 元券配 203 元订单」是按某台服务器
         * 29.01 元/月算出来的，换个账号或换种消费就不成立。
         *
         * 年份一律不写死：「当年 / 次年」，起始日由清零日往前推，
         * 明年、后年同一个模板不用改字。
         */
        // 券的张数是各档取数之和（200×2 + 5×1 = 3 张），不是 items 的档数
        const n = plan.redeem.items.reduce((sum, i) => sum + i.count, 0);
        const minTier = tiers[0]; // tiers 已按面额升序
        const tips = [
          "一单只能用一张券，券多了要拆成多单；每单金额略高于券面最划算（如 200 元券对应 200 元以上的订单）。",
          "券只能抵按需 / 包月，包年用不了；兑换后 30 天有效期，兑完当天下单。",
          // 每档每天限兑 1 张，所以几张券就得铺几天，最后一天正好落在清零日
          ...(n > 1
            ? [
                `${n} 张要分 ${n} 天兑（每档每天限兑 1 张）：从 ${mdAdd(
                  plan.end,
                  -(n - 1),
                )} 起每天兑 1 张，别全压到最后一天。`,
              ]
            : []),
          plan.redeem.leftover > 0
            ? `积分当年 12-31 24:00（次年 1 月 1 日 0 点）清零；尾数 ${plan.redeem.leftover} 分凑不够最低一档（${minTier.face} 元 = ${minTier.cost} 分），会作废。`
            : "积分当年 12-31 24:00（次年 1 月 1 日 0 点）清零，当年不用就没了。",
        ];

        /**
         * 分攒得比额度还多时，多出来的部分换不成券——这是「别为攒分而攒分」的
         * 唯一证据，所以单独提醒；额度够吃的时候不显示，免得每封邮件都在喊。
         */
        const quotaNote =
          plan.projected > plan.quotaPts
            ? `<div style="margin-top:12px;background:${T.orangeBg};border:1px solid #FED7AA;border-radius:12px;padding:12px 16px;color:#7C2D12;font-size:12px;line-height:1.9">
                <b>额度吃不下这么多分</b>：各档年度上限合计 ${plan.quota} 元，兑满只要 ${plan.quotaPts} 分；
                按现在的速度年底有 ${plan.projected} 分，超出的 ${plan.projected - plan.quotaPts} 分今年换不成券，不用为攒分追任务。
              </div>`
            : "";

        return `<div style="margin-top:24px">
          ${sectionLabel("积分规划", `${plan.end} 预计 ${plan.projected} 分 · 可换 ${plan.redeem.value} 元`)}
          <div style="background:${T.card};border:1px solid ${T.line};border-radius:12px;padding:12px 16px 10px">
            <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
              <tr>
                <td style="${head};text-align:left">面额</td>
                <td align="right" style="${head}">需积分</td>
                <td align="right" style="${head}">平台库存</td>
                <td align="right" style="${head}">今年可换</td>
                <td align="right" style="${head}">建议换</td>
              </tr>
              ${rows}
            </table>
            <div style="color:${T.faint};font-size:11px;margin-top:8px;line-height:1.7">
              平台库存是官方当时还剩多少张（全站共享，随时会被兑走；≤ ${STOCK_ALERT} 张标橙）；今年可换 = 年度上限 − 已兑。
              <br>按${plan.rateSource} ${plan.dailyRate} 分/天 + 每周 ${plan.weeklyRate} 分推算
            </div>
          </div>
          ${quotaNote}
          <div style="margin-top:12px;background:${T.greenBg};border:1px solid #D1FADF;border-radius:12px;padding:14px 16px">
            <div style="color:${T.ink};font-size:13px;font-weight:700;margin-bottom:7px">兑换建议</div>
            <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
              ${tips
                .map(
                  (x, i) => `<tr>
                <td width="17" valign="top" style="color:#0E9F6E;font-size:12px;font-weight:700;line-height:1.9">${
                  i + 1
                }</td>
                <td style="color:#14532D;font-size:12px;line-height:1.9">${x}</td>
              </tr>`,
                )
                .join("")}
            </table>
          </div>
        </div>`;
      })()
    : "";

  // 标题里的分数跟头部保持一致：写「今日一共赚了多少」，不是签到这一项的分值
  const subjectPoints = delta > 0 ? `今日 +${delta}` : "今日已签";
  // 有分没到账时主题换成 ⚠️，扫一眼收件箱就知道这封要看
  subject = unsettledResults.length
    ? `⚠️ 华为云签到${gained ? "成功" : "完成"} · ${md} · ${subjectPoints}，${unsettledResults.length} 项未到账（积分 ${pts}）`
    : `✅ 华为云签到${gained ? "成功" : "完成"} · ${md} · ${subjectPoints}（积分 ${pts}）`;

  const pointsText =
    s.pointsBefore != null && s.pointsAfter != null
      ? `${s.pointsBefore} → ${s.pointsAfter}${
          gained
            ? delta > signGained
              ? `（签到 +${signGained}，今日累计 +${delta}）`
              : `（+${signGained}）`
            : // 今天已经签过、但其他任务还在加分：不能写成「无变化」
              delta > 0
              ? `（今日累计 +${delta}）`
              : "（无变化）"
        }`
      : String(pts);

  /**
   * 头部只说「今天一共赚了多少」：药丸本来给数字，小字补连续天数。
   * 但有分没到账时药丸换成「N 项未到账」，数字退到副标题里 ——
   * 这一档信息比「+80 分」更要紧，不能让人以为今天就这些。
   */
  const baseTitle = gained ? "签到成功" : "今日已签到";
  const title = unsettledResults.length
    ? `${baseTitle}，${unsettledResults.length} 项分数没到账`
    : baseTitle;
  const unsettledLine = unsettledResults.length
    ? `另有 ${unsettledResults.length} 项没到账${unsettledHint}：${unsettledResults
        .map((r) => r.title)
        .join("、")}`
    : "";
  const subtitle = [
    delta > 0
      ? `今日累计 +${delta} 分${streak ? `，已连续签到 ${streak} 天` : ""}`
      : `今天已经签过了${streak ? `，已连续签到 ${streak} 天` : ""}，没有重复加分`,
    unsettledLine,
  ]
    .filter(Boolean)
    .join(" · ");

  const starNote = starAttention.length
    ? notice(
        T.orange,
        "Star 任务需要看一眼",
        starAttention.map((r) => esc(`${r.title}：${r.detail}`)).join("<br>"),
        { bg: T.orangeBg },
      )
    : "";

  /**
   * 延迟结算不是故障：Star / 鸿蒙 / DevSpace 的动作都做完了，只是平台还没记分。
   * 但它是「有分没到账」，头部已经转橙，这块就不能再用绿色（绿色在这里等于
   * 「一切都好」，会跟头部打架）；改用橙色说清楚：不用重跑，等就行。
   */
  const delayNote = delayedResults.length
    ? notice(
        T.orange,
        "已执行，等平台结算",
        `${delayedResults.map((r) => esc(`${r.title}：${r.detail}`)).join("<br>")}
         <span style="display:block;margin-top:6px;color:${T.muted}">分数只会晚到、不会丢，明天任务页会显示已完成，不用重跑。</span>`,
        { bg: T.orangeBg },
      )
    : "";

  const body = `
    <div>
      ${statPair(
        statCard("当前积分", pts, "分", delta != null && delta > 0 ? `今日累计 +${delta}` : "与上次记录持平"),
        // 连续签到单独一块：这是唯一会「断」的指标，比单次加分更值得盯
        statCard(
          "连续签到",
          streak || "—",
          "天",
          streak ? "断签会重新计数" : "暂无连续记录",
          T.amber,
        ),
      )}
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:18px">
      ${row("执行时间", `${md} ${hhmmAt(s.at) || hhmm}`)}
      ${row("登录状态", "有效")}
      ${row("下次执行", `明天 ${RUN_AT}`)}
    </table>
    ${updateNote}
    ${chartBlock}
    ${tasksBlock(tasks, { showHeader: false, showChips: false })}
    ${delayNote}
    ${starNote}
    ${planBlock}`;

  lines = [
    `结果：${detail}`,
    `积分：${pointsText}`,
    ...(unsettledResults.length
      ? [`到账：${unsettledResults.length} 项还没到账${unsettledHint} —— ${unsettledResults.map((r) => r.title).join("、")}`]
      : []),
    `时间：${day} ${hhmm}（${weekday}）`,
  ];
  if (updateItems.length) lines.push(`官网任务有更新：${updatePlain}`);
  if (plan) {
    lines.push(
      `积分规划：预计 ${plan.end} 到 ${plan.projected} 分（按${plan.rateSource} ${plan.dailyRate} 分/天推算），建议换 ${formatCombo(plan.redeem.items) || "—"} = ${plan.redeem.value} 元（耗 ${plan.redeem.used} 分）`,
    );
    // 纯文本版也逐档给出「平台库存 / 今年可换 / 建议换几张」，和 HTML 表格同一口径
    lines.push(
      `代金券额度：${[...plan.tiers]
        .sort((a, b) => a.face - b.face)
        .map((t) => {
          const n = plan.redeem.items.find((i) => i.face === t.face)?.count || 0;
          // 纯文本没有颜色，告急就用 ⚠ 顶上去
          const stock =
            t.stock > 0 ? `库存${t.stock}${t.stock <= STOCK_ALERT ? "⚠" : ""}` : "无货";
          return `${t.face}元 ${stock} 可换${t.stock > 0 ? t.remaining : 0} 换${n}`;
        })
        .join(" · ")}`,
    );
    if (plan.projected > plan.quotaPts) {
      lines.push(
        `额度提醒：各档年度上限合计 ${plan.quota} 元、兑满只要 ${plan.quotaPts} 分，超出的 ${plan.projected - plan.quotaPts} 分今年换不成券`,
      );
    }
    // 年份写「当年 / 次年」，起始日由清零日倒推，跨年不用改文案
    const n = plan.redeem.items.reduce((sum, i) => sum + i.count, 0);
    const minTier = [...plan.tiers].sort((a, b) => a.face - b.face)[0];
    lines.push(
      `兑换建议：一单只能用一张券，券多要拆多单、每单金额略高于券面；券只抵按需/包月、30 天有效期，兑完当天下单${
        n > 1 ? `；${n} 张要分 ${n} 天兑，从 ${mdAdd(plan.end, -(n - 1))} 起每天 1 张` : ""
      }；积分当年 12-31 24:00（次年 1 月 1 日 0 点）清零${
        plan.redeem.leftover > 0
          ? `，尾数 ${plan.redeem.leftover} 分凑不够最低一档（${minTier.face} 元 = ${minTier.cost} 分）会作废`
          : ""
      }`,
    );
  }
  if (starAttention.length) lines.push(...starAttention.map((r) => `${r.title}：${r.detail}`));
  if (delayedResults.length) lines.push(...delayedResults.map((r) => `${r.title}：${r.detail}`));
  if (tasks.length) {
    const doneCount = tasks.filter((m) => m.done === true).length;
    lines.push(`任务：已完成 ${doneCount}/${tasks.length} 项，待领 +${pendingSum} 分（需人工）`);
  }

  html = shell({
    band: band({
      // 有分没到账就不给绿：failed → 红，delayed → 橙，全到账才绿
      tone: failedResults.length ? "fail" : delayedResults.length ? "warn" : "ok",
      right: brand,
      title: title,
      subtitle: esc(subtitle),
      // 药丸平时显示「今天一共赚了多少」；有缺项时优先提示缺项
      badge: bandPill(
        unsettledResults.length
          ? `${unsettledResults.length} 项未到账`
          : delta > 0
            ? `+${delta} 分`
            : "今日无新增",
      ),
    }),
    body,
    footer: footerText(`下次执行：明天 ${RUN_AT}`),
  });
} else {
  /**
   * 失败邮件只说人话：发生了什么、要不要我管、怎么补。
   *
   * 以前药丸和标题直接写「退出码 2」——那是给脚本看的，收件人看到只会更困惑。
   * 现在按原因分三种：平台临时故障（橙色、等它恢复）/ 登录失效（红色、要扫码）/
   * 其他签到失败（红色、可手动补）。技术细节只保留「失败环节」一行。
   */
  const rawReason = REASON || "未知（详见日志）";
  const apiDetail = todayState ? checkin?.detail || "" : "";

  /** 接口原始报错 → 一句人话 */
  const humanize = (text) => {
    if (!text) return "";
    if (/GATEWAY_CONNECT_FAILED|实名服务不可用|40004/.test(text)) {
      return "华为云侧的实名服务暂时连不上（网关连接失败），不是你的账号问题";
    }
    if (/超时|timeout/i.test(text)) return "签到接口响应超时，多半是网络一时抖动";
    if (/登录态|未登录|401|10001/.test(text)) return "登录态已失效，需要重新登录";
    if (/bad-json|http-5\d\d/i.test(text)) return "签到接口返回了网关错误页";
    return text.replace(/（api-error）/, "").replace(/^签到接口异常/, "签到接口报错");
  };

  const platformIssue = /GATEWAY_CONNECT_FAILED|实名服务不可用|40004|timeout|超时|bad-json|http-5\d\d/i.test(
    apiDetail,
  );
  const loginIssue = ["1", "3", "4"].includes(CODE);
  const needScan = loginIssue; // 只有登录类问题才需要重新扫码

  /**
   * 退出码 2 不再等于「签到失败」：Star / 鸿蒙 / DevSpace 超时也会是 2。
   * 签到本身成功、只是别的任务没等到确认时，邮件不能说成「签到失败」。
   */
  const checkinOk = Boolean(todayState && checkin && ["signed", "already"].includes(checkin.status));
  const failedTasks = todayState ? (s.results || []).filter((r) => r.status === "failed") : [];
  const otherTasks = checkinOk && failedTasks.length > 0;
  const retryIds = failedTasks.map((r) => r.id).filter(Boolean);

  const fail = otherTasks
    ? {
        tone: "warn",
        title: "签到成功，有任务没跑完",
        badge: "任务未完成",
        subtitle: `${failedTasks.map((r) => r.title).join("、")} 这次没跑完；签到本身已成功，${signBonus} 分已到账，明天会照常重试`,
        stage: failedTasks[0].title,
        session: "正常",
        sessionColor: T.green,
        subject: `⚠️ 华为云签到成功 · ${md} · ${failedTasks.length} 个任务没跑完`,
      }
    : platformIssue
    ? {
        tone: "warn",
        title: "签到没成功",
        badge: "平台临时异常",
        subtitle: `${humanize(apiDetail)}；已连续重试 ${WAIT_MINUTES} 分钟仍未恢复，不用重新登录，过一会儿补一次就行`,
        stage: "签到接口（平台侧异常）",
        session: "正常",
        sessionColor: T.green,
        subject: `⚠️ 华为云签到没成功 · ${md} · 平台临时故障，可补签`,
      }
    : loginIssue
      ? {
          tone: "fail",
          title: "今天没登录上",
          badge: "需要重新登录",
          subtitle: rawReason,
          stage: CODE === "1" ? "扫码登录（超时）" : "登录环节",
          session: "已失效",
          sessionColor: T.red,
          subject: `❌ 华为云签到失败 · ${md} · 需要重新登录`,
        }
      : {
          tone: "fail",
          title: "签到没成功",
          badge: "签到未完成",
          subtitle: humanize(apiDetail) || rawReason,
          stage: apiDetail ? "签到接口" : "运行过程",
          session: apiDetail ? "正常" : "未确认",
          sessionColor: apiDetail ? T.green : T.muted,
          subject: `❌ 华为云签到没成功 · ${md} · 可手动补签`,
        };

  const codeStyle = `display:block;margin-top:6px;background:#fff;border:1px solid ${T.line};
    padding:7px 10px;border-radius:6px;font-family:ui-monospace,Menlo,monospace;font-size:11px;
    line-height:1.9;color:${T.ink};word-break:break-all`;
  /** 长命令拆成两行，比用 && 串起来好读，也不会顶出提示框 */
  const retryCmdHtml = `# 在仓库目录执行<br>GROW_TASKS=checkin node src/cli.mjs run`;

  subject = fail.subject;
  lines = [
    `原因：${fail.subtitle}`,
    `时间：${day} ${hhmm}（${weekday}）`,
    ...(updateItems.length ? [`官网任务有更新：${updatePlain}`] : []),
    otherTasks
      ? `影响：签到分已到账，这 ${failedTasks.length} 项还没跑完：${failedTasks.map((r) => r.title).join("、")}`
      : `影响：今天这 ${signBonus} 分还没到账`,
    `处理：${
      otherTasks
        ? `重跑没跑完的任务（仓库目录下）：GROW_TASKS=${retryIds.join(",")} node src/cli.mjs run`
        : needScan
          ? `仓库目录下执行 ${DAILY_CMD} 扫码补签`
          : `重跑签到：${RETRY_CMD}`
    }`,
  ];

  const fixBlock = otherTasks
    ? notice(
        T.orange,
        "怎么补（约 10 秒，不用扫码）",
        `签到已经完成，只有上面这项没跑完。重跑这些任务即可：<br>
         <code style="${codeStyle}"># 在仓库目录执行<br>GROW_TASKS=${esc(
           retryIds.join(","),
         )} node src/cli.mjs run</code>
         <span style="display:block;margin-top:7px;color:${T.muted}">已经 Star 过的仓库不会重复 Star，只会再等一次确认。</span>`,
        { bg: T.orangeBg },
      )
    : needScan
    ? notice(
        T.red,
        "怎么补（要扫一次码）",
        `在本机终端、仓库目录下执行<br>
         <code style="${codeStyle}">${esc(DAILY_CMD)}</code>
         <span style="display:block;margin-top:7px;color:${T.muted}">浏览器会弹出来等你扫码，扫完自动补签。</span>`,
        { bg: T.redBg },
      )
    : notice(
        T.orange,
        "怎么补（约 10 秒，不用扫码）",
        `${platformIssue ? "登录态还在，平台恢复后" : ""}重跑一次签到就行：<br>
         <code style="${codeStyle}">${retryCmdHtml}</code>
         <span style="display:block;margin-top:7px;color:${T.muted}">也可以打开成长中心，手点一下「签到」，这 ${signBonus} 分同样会到账。</span>`,
        { bg: T.orangeBg },
      );

  const body = `
    <div>
      ${statPair(
        otherTasks
          ? statCard("签到得分", `+${signBonus}`, "分", "已到账", T.amber)
          : statCard("签到得分", "0", `/ ${signBonus} 分`, "今天这次没加上", T.red),
        statCard(
          "当前积分",
          s.pointsAfter ?? "?",
          "分",
          !todayState
            ? "上次记录，今天没取到最新"
            : otherTasks
              ? `签到 +${signBonus} 已计入`
              : delta != null && delta > 0
                ? `其他任务 +${delta} 已到账`
                : s.pointsAfter != null
                  ? "最近记录"
                  : "暂无数据",
        ),
      )}
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:18px">
      ${row("发生时间", `${md} ${hhmm}`)}
      ${row("登录状态", fail.session, fail.sessionColor)}
      ${row("失败环节", `<span style="font-weight:400;color:${T.muted}">${esc(fail.stage)}</span>`)}
    </table>
    ${fixBlock}
    ${updateNote}`;

  html = shell({
    band: band({
      tone: fail.tone,
      right: brand,
      title: fail.title,
      subtitle: esc(fail.subtitle),
      badge: bandPill(fail.badge),
    }),
    body,
    footer: footerText(`下次执行：明天 ${RUN_AT}`),
  });
}

if (updateItems.length) subject += "｜任务有更新";

const text = [subject, "", ...lines].join("\n");

// 调试用：把 HTML 落盘，方便本地渲染截图检查版式（GROW_MAIL_HTML_OUT=/tmp/x.html）
if (process.env.GROW_MAIL_HTML_OUT) {
  writeFileSync(process.env.GROW_MAIL_HTML_OUT, html);
  console.log(`[mail-result] HTML 已写入 ${process.env.GROW_MAIL_HTML_OUT}`);
}

if (DRY) {
  console.log(`[dry] 发件人：${FROM_NAME}`);
  console.log(`[dry] 主题：${subject}\n`);
  console.log(text);
  console.log("\n（HTML 版式已生成，实际发送时会一并带上）");
  process.exit(0);
}

if (!mailConfigured()) {
  console.error("[mail-result] 没有邮件配置（data/account.json 的 mail 段），结果邮件发不出去");
  process.exit(1);
}

const attachments = chartPng
  ? [{ filename: "points-7d.png", content: chartPng, cid: "points7" }]
  : null;

const sent = await sendMail(subject, text, html, attachments, { fromName: FROM_NAME });
if (sent) console.log(`[mail-result] 已发送：${subject}`);
else console.error("[mail-result] 发送失败");
process.exit(sent ? 0 : 1);
