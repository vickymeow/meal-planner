// 两个角色走查（小管家 #144033，Vicky 要的）：妈妈、小陈各开一个浏览器，用测试数据从头走一遍，每页截一张图，合成一个 PDF。
// 不连真的 Supabase：跟 smoke 一样用本机假后端（测试家庭、测试数据），不碰正式家庭，不部署。
// 用法：node tests/walkthrough.mjs [输出 PDF 路径]。截图在 tests/shots/walk/（不进仓库）。
import { createRequire } from "module";
import http from "http";
import fs from "fs";
import path from "path";
const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT_DIR = path.join(ROOT, "tests", "shots", "walk");
fs.mkdirSync(OUT_DIR, { recursive: true });
const PDF = process.argv[2] || path.join(OUT_DIR, "walkthrough.pdf");
const H = "testhousehold000000000000000000";

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// —— 假后端：mp_pull / mp_push（两个浏览器共用一份）——
const db = new Map();
let clock = Date.parse("2026-01-01T00:00:00Z");
const tick = () => new Date((clock += 1)).toISOString();
async function fakeSupabase(route) {
  const url = route.request().url();
  const body = JSON.parse(route.request().postData() || "{}");
  if (body.h !== H) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ message: "unknown household" }) });
  if (url.endsWith("/rpc/mp_push")) {
    for (const x of body.items) { const at = tick(); db.set(x.id, { id: x.id, data: x.id.startsWith("photo:") ? Object.assign({}, x.data, { _ver: at }) : x.data, deleted: !!x.deleted, by: x.by, at }); }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, now: tick() }) });
  }
  if (/\/rpc\/mp_(push_sub|feedback_add)$/.test(url)) return route.fulfill({ contentType: "application/json", body: '{"ok":true}' });
  const since = body.since;
  const items = [...db.values()].filter((i) => (since ? i.at > since : !i.deleted));
  return route.fulfill({ contentType: "application/json", body: JSON.stringify({ now: tick(), items }) });
}
function dayTz() { const h = new Date().getUTCHours(); for (let k = -11; k <= 14; k++) { const lh = (h + k + 24) % 24; if (lh >= 10 && lh <= 14) return k >= 0 ? `Etc/GMT-${k}` : `Etc/GMT+${-k}`; } return "UTC"; }
const TZ = dayTz();

const browser = await chromium.launch();
async function phone(me) {
  const ctx = await browser.newContext({ ...devices["iPhone 13"], locale: "zh-CN", timezoneId: TZ });
  await ctx.route("**/rest/v1/rpc/**", fakeSupabase);
  await ctx.route("**/functions/v1/mp-notify", (r) => r.fulfill({ contentType: "application/json", body: '{"sent":0}' }));
  await ctx.route("**/functions/v1/mp-ai", (r) => {
    const b = JSON.parse(r.request().postData() || "{}");
    // 私有存储签名：测试照片换成仓库里的样图
    if (b.task === "sign") { const urls = {}; (b.paths || []).forEach((p) => { urls[p] = BASE + "/photos/samples/handle-pot.svg#" + p; }); return r.fulfill({ contentType: "application/json", body: JSON.stringify({ urls, ttl: 21600 }) }); }
    return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "paused" }) });
  });
  await ctx.route("**/image.pollinations.ai/**", (r) => r.abort());
  await ctx.route("**/api.open-meteo.com/**", (r) => {
    const time = []; for (let i = -1; i < 9; i++) { const d = new Date(); d.setDate(d.getDate() + i); time.push(d.toISOString().slice(0, 10)); }
    r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time, weather_code: time.map(() => 1), temperature_2m_max: time.map(() => 18), temperature_2m_min: time.map(() => 9) } }) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/pollinations|net::ERR_FAILED|status of 50[23]/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${BASE}/?h=${H}&me=${me}`);
  await page.waitForTimeout(700);
  return { page, errors, ctx };
}

const steps = [];
let n = 0;
async function shot(p, who, title, did, saw, ok, opts) {
  n++;
  // 存 JPEG（质量 72）：PNG 合出来的 PDF 有 12MB，房间附件传不上（小管家 #144096）
  const file = path.join(OUT_DIR, String(n).padStart(2, "0") + ".jpg");
  await p.screenshot({ path: file, type: "jpeg", quality: 72, ...(opts || {}) });
  steps.push({ n, who, title, did, saw, ok, file });
  console.log((ok ? "✓ " : "✗ ") + n + " " + who + " · " + title + " — " + saw);
}
const sync = async (...ps) => { for (const p of ps) await p.evaluate(() => MPStore.syncNow()); for (const p of ps) await p.evaluate(() => MPStore.syncNow()); await ps[0].waitForTimeout(200); };
const closeSheet = (p) => p.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
const txt = (p, sel) => p.locator(sel).first().innerText().catch(() => "");
const vis = (p, sel) => p.locator(sel).first().isVisible().catch(() => false);
// 滚到元素：首页会随同步重画，scrollIntoViewIfNeeded 等「稳定」时元素可能已经被换掉（Desktop 代跑第 10 步）。
// 改成每次现找现滚，不等稳定；滚不到也不中断，截图照拍
// 首页上的点击同理：现找现点（el.click()），不等稳定
const tap = async (loc, wait) => { await loc.first().evaluate((el) => el.click(), null, { timeout: 5000 }); await loc.page().waitForTimeout(wait || 250); };
const scr = async (loc) => { await loc.first().evaluate((el) => el.scrollIntoView({ block: "center" }), null, { timeout: 3000 }).catch(() => {}); await loc.page().waitForTimeout(150); };

const mom = await phone("mom");
const chen = await phone("chen");
const M = mom.page, C = chen.page;
let fatal = null;
try {

// 测试数据：今晚两道菜、明天一道；红烧肉有一张（测试用）照片
const today = await M.evaluate(() => { const f = (k) => { const d = new Date(); d.setDate(d.getDate() + k); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }; return [f(0), f(1)]; });
await M.evaluate(([d0, d1]) => {
  MPStore.put("dinner:" + d0, { dishes: ["红烧肉", "番茄炒蛋"] });
  // 明天也做番茄炒蛋：番茄有两笔用量（今晚、明晚），用来测「只勾一笔」（Codex #144057）
  MPStore.put("dinner:" + d1, { dishes: ["清蒸鲈鱼", "番茄炒蛋"] });
  MPStore.put("photo:红烧肉", { path: "f0123456789abcdef01234567/test-hsr.jpg", ai: false, t: Date.now() });
}, today);
await sync(M, C);
await M.reload(); await C.reload(); await M.waitForTimeout(700); await C.waitForTimeout(400);

// ========== 妈妈 ==========
await M.click("#nav-today"); await M.waitForTimeout(200);
await tap(M.locator("#home-root .hm-days button").nth(0), 300);
{
  const vt = (await txt(M, "#home-root .hm-vt")).replace(/\n/g, "");
  const plates = await M.locator("#home-root .hm-plate").count();
  await shot(M, "妈妈", "首页", "打开 App，看今天", `竖排标题「${vt}」，${plates} 个盘子（红烧肉、番茄炒蛋），日期和农历在下面`, plates === 2 && /两味/.test(vt));
}
{
  await scr(M.locator("#home-root .hm-din"));
  const hd = await txt(M, "#home-root .hm-din .hm-hd");
  const avs = await M.locator("#home-root .hm-din .hm-av").count();
  const extra = /按平时|还没人改|点自己的头像/.test(await txt(M, "#home-root .hm-din"));
  await shot(M, "妈妈", "谁来吃", "往下滑到「谁来吃」", `标题「${hd.replace(/\n/g, "")}」，${avs} 个头像；${extra ? "还有多余说明" : "没有多余说明"}`, avs === 4 && !extra);
}
{
  await M.evaluate(() => document.querySelector("#view-home .screen-scroll")?.scrollTo(0, 0));
  await tap(M.locator("#home-plan, #home-week"), 400);
  const top = await txt(M, "#view-today .wk-top");
  const homeLit = await M.evaluate(() => document.getElementById("nav-today").classList.contains("on"));
  await shot(M, "妈妈", "定一周", "首页点「定一周」", `顶上「${top.replace(/\n/g, " ")}」，底栏首页${homeLit ? "还亮着" : "不亮"}`, /回首页/.test(top) && !homeLit);
  await M.click("#wk-back-mom"); await M.waitForTimeout(300);
}
{
  await M.click("#nav-menu"); await M.waitForTimeout(400);
  const imgs = await M.locator("#menu-list img, #menu-list .dish-tile").count();
  await shot(M, "妈妈", "菜谱", "点底栏「菜谱」", `首屏是菜图格子（${imgs} 张），顶上搜索和「＋」`, imgs > 0 && await vis(M, "#menu-plus"));
}
{
  await M.click("#nav-buy"); await M.waitForTimeout(300);
  await M.locator("#shop-store-row button", { hasText: "Costco" }).click();
  await M.fill("#costco-name", "牛奶"); await M.fill("#costco-qty", "2 盒"); await M.click("#costco-add-btn"); await M.waitForTimeout(300);
  await closeSheet(M);
  const head = await txt(M, "#view-buy .day-head");
  const has = /牛奶/.test(await txt(M, "#costco-list"));
  await scr(M.locator("#costco-list"));
  await shot(M, "妈妈", "共享购物清单", "点底栏「买菜」，选 Costco，加「牛奶 2 盒」", `标题「${head.replace(/\n/g, " ").slice(0, 20)}」，牛奶${has ? "已经在 Costco 下面" : "没出现"}`, /共享购物清单/.test(head) && has);
}
{
  await sync(M, C);
  await M.click("#nav-menu"); await M.waitForTimeout(200);
  await M.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await M.waitForTimeout(150);
  await M.locator("#menu-list .menu-row", { hasText: "红烧肉" }).first().click(); await M.waitForTimeout(700);
  if (!(await vis(M, ".sheet .rec-grid"))) await M.locator(".sheet .rec-more").click();
  await M.waitForTimeout(300);
  const made = await M.evaluate(() => { const i = document.querySelector(".sheet .ing-head img.dish-photo"); return i ? !i.classList.contains("is-raw") : null; });
  await shot(M, "妈妈", "做法页（成片）", "菜谱里点红烧肉，展开「更多」", `照片是成片（外沿淡出），「更多」里有「${await txt(M, ".sheet .rec-view")}」，顶上有 ×`, made === true && await vis(M, ".sheet .rec-close"));
  await M.locator(".sheet .rec-view").click(); await M.waitForTimeout(400);
  const raw = await M.evaluate(() => { const i = document.querySelector(".sheet .ing-head img.dish-photo"); return !!i && i.classList.contains("is-raw"); });
  await shot(M, "妈妈", "做法页（原片）", "点「看原片」", `照片整张原样放、不淡边，按钮变成「${await txt(M, ".sheet .rec-view")}」`, raw);
  await closeSheet(M);
}

// ========== 小陈 ==========
await sync(C, M); await C.reload(); await C.waitForTimeout(700);
await C.click("#nav-today"); await C.waitForTimeout(200);
await tap(C.locator("#home-root .hm-days button").nth(0), 300);
{
  const vt = (await txt(C, "#home-root .hm-vt")).replace(/\n/g, "");
  await shot(C, "小陈", "首页", "打开 App，看今天", `竖排标题「${vt}」，今晚两道菜`, /两味/.test(vt));
}
{
  await scr(C.locator('#home-root .hm-mb[data-act="bf"]'));
  await tap(C.locator('#home-root .hm-mb[data-act="bf"]'), 300);
  const sheetT = await txt(C, ".sheet");
  await shot(C, "小陈", "选我的早餐（单子）", "首页早点那块点「选我的早餐」", `弹出选早饭的单子：${/同上次/.test(sheetT) ? "有「同上次」，" : ""}${/这天不吃/.test(sheetT) ? "有「这天不吃」" : ""}`, /这天不吃/.test(sheetT));
  const opt = C.locator(".sheet button", { hasText: "馄饨" }).first();
  if (await opt.count()) { await opt.click(); await C.waitForTimeout(250); }
  const cta = C.locator(".sheet .sheet-cta").first();
  if (await cta.isVisible().catch(() => false)) { await cta.click(); await C.waitForTimeout(250); }
  await closeSheet(C); await C.waitForTimeout(200);
  // 关掉单子后首页会再重画一次：等新的早点块出现「馄饨」再读（小管家 #144086）
  await C.locator("#home-root .hm-mb", { hasText: "馄饨" }).first().waitFor({ timeout: 4000 }).catch(() => {});
  const mb = await txt(C, '#home-root .hm-mb');
  await scr(C.locator('#home-root .hm-mb'));
  await shot(C, "小陈", "选我的早餐（选好）", "选「馄饨」", `首页早点写「${mb.replace(/\n/g, " ").slice(0, 30)}」`, /馄饨/.test(mb));
}
{
  await C.click("#nav-buy"); await C.waitForTimeout(300);
  const row = C.locator("#costco-list .buy-row", { hasText: "牛奶" }).first();
  const seen = await row.count();
  if (seen) { await scr(row); const st = row.locator(".b-state"); if (await st.count()) await st.first().click(); else await row.click(); await C.waitForTimeout(300); }
  const rowT = seen ? await row.innerText() : "";
  await shot(C, "小陈", "共享购物清单勾掉牛奶", "买菜页找到妈妈加的「牛奶 2 盒」，点一下勾掉", seen ? `看到妈妈加的牛奶；勾完写「${rowT.replace(/\n/g, " ").slice(0, 30)}」` : "没看到妈妈加的牛奶", !!seen && /买好了/.test(rowT));
}
// Codex #144057：多笔用量只勾一餐——番茄今晚、明晚各一笔，小陈展开只勾第一笔
const tomatoOf = (p) => p.locator("#buy-list .buy-row").filter({ has: p.locator(".b-name", { hasText: /^番茄/ }) }).first();
{
  if (!(await vis(C, "#buy-list"))) await C.click("#buy-toggle").catch(() => {});
  const t = tomatoOf(C);
  const has = await t.count();
  let parts = 0, after = "";
  if (has) {
    await scr(t);
    await t.locator(".split-btn").click().catch(() => {}); await C.waitForTimeout(200);
    parts = await C.locator("#buy-list .buy-part").count();
    if (parts) { await C.locator("#buy-list .buy-part").first().locator(".b-state").click(); await C.waitForTimeout(300); }
    after = await t.innerText();
  }
  await shot(C, "小陈", "共享购物清单勾一笔", "番茄有今晚、明晚两笔，点「分开勾」只勾第一笔", has ? `列出 ${parts} 笔；勾完写「${after.replace(/\n/g, " ").slice(0, 40)}」` : "没找到番茄", parts === 2 && /还差/.test(after) && !/✓ 买好了/.test(after));
}
{
  await sync(C, M);
  await C.click("#nav-today"); await C.waitForTimeout(200);
  await tap(C.locator("#home-root .hm-days button").nth(0), 200);
  const sb = C.locator('#home-root .bm-sb[data-name="红烧肉"]');
  await scr(sb); await tap(sb, 300);
  await C.fill("#bm-text", "妈妈今天的肉真香");
  await shot(C, "小陈", "夹一枚书签（写）", "红烧肉下面点「夹一枚书签」，写一句", "单子上写「你说，小宝写」，有现成句子可挑", /你说，小宝写/.test(await txt(C, ".sheet")));
  await C.locator(".sheet .sheet-cta", { hasText: "写好了" }).click(); await C.waitForTimeout(300);
  const ht = (await txt(C, ".sheet .bm-ht")).trim(), ft = await txt(C, ".sheet .bm-paper footer");
  await shot(C, "小陈", "夹一枚书签（预览）", "点「写好了」看预览", `正文「${ht}」，落款「${ft.replace(/\n/g, " ")}」，配一张简笔画`, ht === "姥姥今天的肉真香。" && /爸爸说/.test(ft));
  await C.locator(".sheet .bm-ok").click(); await C.waitForTimeout(300);
}

// ========== 妈妈：书签、回望；两边互看 ==========
await sync(C, M);
await M.reload(); await M.waitForTimeout(800);
await M.click("#nav-today"); await M.waitForTimeout(200);
await tap(M.locator("#home-root .hm-days button").nth(0), 300);
{
  const ib = await txt(M, "#home-root .bm-ib");
  await M.evaluate(() => document.querySelector("#view-home .screen-scroll")?.scrollTo(0, 0));
  await shot(M, "妈妈", "书签收件箱", "刷新后回首页", ib ? `顶上收件箱「${ib.replace(/\n/g, " ").slice(0, 30)}」` : "没看到收件箱", /夹了一枚书签/.test(ib));
  await tap(M.locator("#home-root .bm-ib"), 400);
  const ht = (await txt(M, ".sheet .bm-ht")).trim();
  await shot(M, "妈妈", "信笺", "点收件箱", `信笺上是原话「${ht}」，落款「${(await txt(M, ".sheet .bm-paper footer")).replace(/\n/g, " ")}」`, ht === "姥姥今天的肉真香。");
  await M.locator(".sheet .bm-take").click(); await M.waitForTimeout(300);
}
{
  await M.click("#nav-album"); await M.waitForTimeout(500);
  await shot(M, "妈妈", "回望", "点底栏「回望」", `周刊封面「${(await txt(M, "#view-album")).replace(/\n/g, " ").slice(0, 24)}」`, /家常/.test(await txt(M, "#view-album")));
}
{
  // 小陈改的（早饭、勾掉牛奶），妈妈刷新后能看到
  await M.click("#nav-today"); await M.waitForTimeout(200);
  await tap(M.locator("#home-root .hm-days button").nth(0), 300);
  await scr(M.locator("#home-root .hm-bf"));
  const bf = await txt(M, "#home-root .hm-bf");
  await shot(M, "妈妈", "两边互看：小陈的早饭", "妈妈刷新后看首页早点", /馄饨/.test(bf) ? "看到小陈点的馄饨，写着谁吃" : "没看到小陈点的早饭", /馄饨/.test(bf));
  await M.click("#nav-buy"); await M.waitForTimeout(300);
  const row = M.locator("#costco-list .buy-row", { hasText: "牛奶" }).first();
  await scr(row);
  const rt = (await row.count()) ? await row.innerText() : "";
  await shot(M, "妈妈", "两边互看：牛奶已买", "妈妈看买菜页", /买好了/.test(rt) ? "牛奶已经是「买好了」（小陈勾的）" : "牛奶还没显示买好：" + rt.replace(/\n/g, " ").slice(0, 30), /买好了/.test(rt));
  // 小陈只勾了番茄的一笔：妈妈这边另一笔还没勾，然后撤销
  if (!(await vis(M, "#buy-list"))) await M.click("#buy-toggle").catch(() => {});
  const t = tomatoOf(M);
  const tt = (await t.count()) ? await t.innerText() : "";
  await scr(t);
  await shot(M, "妈妈", "两边互看：番茄只勾了一笔", "妈妈刷新后看番茄那一行", tt ? `写「${tt.replace(/\n/g, " ").slice(0, 40)}」——另一笔还没勾` : "没找到番茄", /还差/.test(tt) && !/✓ 买好了/.test(tt));
  if (tt) {
    await t.locator(".split-btn").click().catch(() => {}); await M.waitForTimeout(200);
    const b = M.locator("#buy-list .buy-part.bought .b-state").first();
    if (await b.count()) { await b.click(); await M.waitForTimeout(300); }
    const ut = await t.innerText();
    await shot(M, "妈妈", "撤销那一笔", "展开番茄，把小陈勾的那一笔点回来", `写「${ut.replace(/\n/g, " ").slice(0, 40)}」，两笔都没勾`, !/还差/.test(ut) && !/✓ 买好了/.test(ut) && (await M.locator("#buy-list .buy-part.bought").count()) === 0);
  }
}
{
  // 妈妈加的牛奶、妈妈收好书签 → 小陈刷新后能看到
  await sync(M, C); await C.reload(); await C.waitForTimeout(800);
  await C.click("#nav-buy"); await C.waitForTimeout(300);
  const rt = await txt(C, "#costco-list");
  await scr(C.locator("#costco-list"));
  await shot(C, "小陈", "两边互看：刷新后", "小陈刷新后看买菜页", /牛奶/.test(rt) ? "妈妈加的牛奶在，状态是买好了" : "没看到牛奶", /牛奶/.test(rt) && /买好了/.test(rt));
}

} catch (e) {
  // 中途出错：已经截的照样进 PDF，再加一页写清停在哪、报什么错（两部手机各截一张当时的样子）
  fatal = e;
  console.log("✗ 走到第 " + (n + 1) + " 步出错：" + (e && e.message || e));
  const where = "第 " + (n + 1) + " 步（上一步是「" + (steps.length ? steps[steps.length - 1].title : "开始") + "」之后）";
  await shot(M, "妈妈", "出错时的样子", "脚本停在" + where, String(e && e.message || e).split("\n")[0].slice(0, 200), false).catch(() => {});
  await shot(C, "小陈", "出错时的样子", "脚本停在" + where, String(e && e.message || e).split("\n")[0].slice(0, 200), false).catch(() => {});
}
const errs = [...mom.errors.map((e) => "妈妈：" + e), ...chen.errors.map((e) => "小陈：" + e)];
console.log("脚本报错：" + (errs.length ? errs.join(" | ") : "无"));

// —— 合成一个 PDF：每页一张截图 + 一句说明 ——
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const bad = steps.filter((s) => !s.ok);
const sha = process.env.WALK_COMMIT || "";
let html = `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 14mm; }
body { font-family: "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif; color: #2b2118; }
.pg { page-break-after: always; display: flex; gap: 18px; align-items: flex-start; }
.pg img { width: 300px; border: 1px solid #d9c9ad; border-radius: 10px; }
.tx { flex: 1; font-size: 14px; line-height: 1.7; }
h1 { font-size: 22px; margin: 0 0 6px; } h2 { font-size: 18px; margin: 0 0 10px; }
.k { color: #75604d; } .ok { color: #4d5f2c; font-weight: 700; } .no { color: #b33a2b; font-weight: 700; }
</style></head><body>
<div class="pg" style="display:block"><h1>MealSea 第二批走查（两个角色）</h1>
<p>代码：batch2-buy-split ${esc(sha)}。手机尺寸 iPhone 13。只用测试数据（测试家庭、本机假同步后端），没连正式家庭，没部署。</p>
<p>妈妈：首页 → 谁来吃 → 定一周 → 菜谱 → 共享购物清单 → 做法页（成片 / 原片）→ 书签收件箱和信笺 → 回望。<br>小陈：首页 → 选我的早餐 → 共享购物清单（勾掉牛奶；番茄两笔只勾一笔）→ 夹一枚书签。<br>两边各开一个浏览器：妈妈加牛奶，小陈看到并勾掉；小陈点早饭、只勾番茄一笔、夹书签，妈妈刷新后看到，再撤销那一笔。</p>
${fatal ? `<p class="no">脚本中途停了：${esc(String(fatal.message || fatal).split("\n")[0].slice(0, 200))}。后面的步骤没走，最后两页是停下时两部手机的样子。</p>` : ""}
<p>结果：共 ${steps.length} 页，${bad.length ? `<span class="no">${bad.length} 页有问题：${esc(bad.map((s) => s.n + " " + s.title).join("、"))}</span>` : '<span class="ok">都没问题</span>'}。脚本报错：${errs.length ? esc(errs.join("；")) : "无"}。</p>
<p><b>分两栏说（Codex #144057）：</b>本机模拟同步——就是这份 PDF，两个浏览器共用本机假后端；Vercel 预览实测——这份里没有做，另算。</p>
<p class="k">没测：真 iPhone（Safari 渲染、翻页、影子）、跨设备真机、正式 Muse、真照片抠图（这次不做）。照片是测试样图。</p></div>`;
for (const s of steps) {
  const b64 = fs.readFileSync(s.file).toString("base64");
  html += `<div class="pg"><img src="data:image/jpeg;base64,${b64}"><div class="tx"><h2>${s.n}. ${esc(s.who)} · ${esc(s.title)}</h2>
<p><span class="k">做了什么：</span>${esc(s.did)}</p><p><span class="k">看到什么：</span>${esc(s.saw)}</p>
<p><span class="k">有没有问题：</span>${s.ok ? '<span class="ok">没有</span>' : '<span class="no">有，见上一行</span>'}</p></div></div>`;
}
html += "</body></html>";
const pp = await (await browser.newContext()).newPage();
await pp.setContent(html, { waitUntil: "load" });
await pp.pdf({ path: PDF, format: "A4", printBackground: true });
console.log("PDF：" + PDF + "，" + steps.length + " 页截图，有问题 " + bad.length + " 页");
await browser.close(); server.close();
