/**
 * 积分兑换额度：直接问成长中心要「每档还剩几张」。
 *
 * 接口是页面自己用的 POST /v1/hdgrowservice/user/prizes，返回每档代金券的
 * 面额、所需积分、库存、年度上限（max_exchange_per_user）和**今年还剩几张**
 * （max_quantity）。只读，不会兑换任何东西。
 */
import { launchBrowser, newContext } from "./browser.mjs";
import { openApiPage } from "./api.mjs";
import { URLS } from "./config.mjs";

const PATH = "/v1/hdgrowservice/user/prizes";
const RECORDS_PATH = "/v1/hdgrowservice/user/exchange/records?page_no=1&page_size=100";

/**
 * 年度剩余张数 = 年度上限 − 今年已兑换数量。
 *
 * 注意 max_quantity 不是「还剩几张」，它是「这一次最多能换几张」：
 * 受每日限兑 1 张和当前积分影响，可换的档位永远返回 1，积分不够就返回 0。
 * 所以要用兑换记录里的 quantity 去扣，再用 exchange_status 判断是否已到上限。
 *
 * @returns {Promise<null | Array<{name:string, face:number, cost:number, remaining:number, cap:number, stock:number}>>}
 *   登录态失效或接口异常时返回 null，调用方跳过这块内容即可
 */
export async function fetchPrizeQuotas() {
  const browser = await launchBrowser({ headless: true });
  try {
    const context = await newContext(browser);
    const page = await openApiPage(context);
    const r = await page.evaluate(
      async ({ url, recUrl }) => {
        const read = async (u, init) => {
          const res = await fetch(u, { credentials: "include", ...init });
          return { status: res.status, text: await res.text() };
        };
        return {
          prizes: await read(url, {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: "{}",
          }),
          records: await read(recUrl, { method: "GET", headers: { accept: "application/json" } }),
        };
      },
      { url: URLS.api + PATH, recUrl: URLS.api + RECORDS_PATH },
    );
    if (r.prizes.status !== 200) return null;
    const json = JSON.parse(r.prizes.text);
    if (json?.code !== 0) return null;

    // 今年已兑换各档的张数（记录拿不到就当 0，只影响能否换满上限）
    const used = new Map();
    try {
      const recJson = JSON.parse(r.records.text);
      for (const rec of recJson?.data?.records || []) {
        used.set(rec.prize_id, (used.get(rec.prize_id) || 0) + (Number(rec.quantity) || 1));
      }
    } catch {
      /* 记录接口抽风就按 0 算 */
    }

    return (json.data?.records || []).map((p) => {
      const cap = Number(p.max_exchange_per_user) || 0;
      const limitReached = (p.exchange_status || []).includes("LIMIT_REACHED");
      const stock = Number(p.available_stock) || 0;
      const left = limitReached ? 0 : Math.max(0, cap - (used.get(p.id) || 0));
      return {
        name: p.name,
        face: Number(p.face_value),
        cost: Number(p.bonus),
        cap,
        stock,
        remaining: stock > 0 ? left : 0,
      };
    });
  } catch {
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}
