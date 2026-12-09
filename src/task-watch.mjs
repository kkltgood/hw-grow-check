/**
 * 官网任务清单变化监控。
 *
 * 成长中心的任务会悄悄改版：加一个新任务、把 10 分改成 30 分、或者直接下线。
 * 自动化只在代码里写死了已知任务，官网新增的任务不会自己跑；所以每次运行都把
 * 当前任务清单存一份快照，和上次比对，把差异写进结果邮件，提醒人去确认。
 *
 * 快照按 task_tag 对齐（没有 tag 才退回标题），标题只是改了空格 / 叫法不会误报。
 * 第一次运行没有快照时只落盘、不提醒，避免把全部任务当成「新增」。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "tasks-snapshot.json";
const norm = (s) => String(s || "").replace(/\s+/g, "").trim();

function ymd(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** 任务身份：优先 tag（稳定），没有 tag 再用去空白后的标题 */
export function taskKey(t) {
  return t?.tag ? `tag:${t.tag}` : `title:${norm(t?.title)}`;
}

function shape(t) {
  return {
    key: taskKey(t),
    tag: t.tag || null,
    title: String(t.title || "").trim(),
    bonus: Number(t.bonus) || 0,
    cycle: String(t.cycle || "").toUpperCase(),
  };
}

/**
 * 纯函数：对比两次任务清单。
 * 只关心“加任务 / 删任务 / 分值或周期变了”，标题措辞微调不算。
 */
export function diffTasks(prevTasks = [], currentTasks = []) {
  const before = new Map((prevTasks || []).map((t) => [taskKey(t), t]));
  const after = new Map((currentTasks || []).map((t) => [taskKey(t), t]));

  const added = [...after.entries()].filter(([k]) => !before.has(k)).map(([, t]) => t);
  const removed = [...before.entries()].filter(([k]) => !after.has(k)).map(([, t]) => t);
  const changed = [];

  for (const [key, t] of after) {
    const old = before.get(key);
    if (!old) continue;
    const fields = [];
    if (Number(old.bonus) !== Number(t.bonus)) {
      fields.push({ field: "bonus", from: Number(old.bonus) || 0, to: Number(t.bonus) || 0 });
    }
    if (String(old.cycle || "").toUpperCase() !== String(t.cycle || "").toUpperCase()) {
      fields.push({ field: "cycle", from: String(old.cycle || ""), to: String(t.cycle || "") });
    }
    // 去掉空白后比标题：改叫法会影响按标题匹配的任务，只改空格不算
    if (norm(old.title) !== norm(t.title)) {
      fields.push({ field: "title", from: String(old.title || ""), to: String(t.title || "") });
    }
    if (fields.length) changed.push({ ...t, changes: fields });
  }

  return {
    added,
    removed,
    changed,
    count: added.length + removed.length + changed.length,
  };
}

/**
 * 记录本次任务清单，返回和上次的差异；没有差异或首次运行返回 null。
 * 任务接口异常（空列表）时不写快照，免得下一次把所有任务都报成新增。
 */
export function trackTaskUpdates(dataDir, tasks, { now = new Date() } = {}) {
  const list = (tasks || []).filter((t) => t?.title);
  if (!list.length) return null;

  const path = join(dataDir, FILE);
  let prev = null;
  try {
    if (existsSync(path)) prev = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    prev = null;
  }

  const current = list.map(shape);
  const diff = prev?.tasks?.length ? diffTasks(prev.tasks, current) : null;

  // 快照始终更新到最新：这次报过的变化，下次不再重复报
  writeFileSync(
    path,
    JSON.stringify({ date: ymd(now), at: now.toISOString(), tasks: current }, null, 2),
    "utf8",
  );

  if (!diff?.count) return null;
  return { ...diff, since: prev?.date || null, at: now.toISOString() };
}
