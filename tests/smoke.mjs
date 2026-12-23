// 冒烟测试：两部模拟 iPhone（妈妈 + 小陈）共用一个假的同步后端，
// 按 CLAUDE-HANDOVER 第 6 节的验收清单逐项检查。
// 用法：在仓库根目录 `node tests/smoke.mjs`（需要 playwright）。截图存到 SHOTS 目录。
import { createRequire } from "module";
import http from "http";
import fs from "fs";
import path from "path";
const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SHOTS = process.env.SHOTS || path.join(ROOT, "tests", "shots");
fs.mkdirSync(SHOTS, { recursive: true });
const H = "testhousehold000000000000000000";

// —— 静态文件服务 ——
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// —— 假的 Supabase：和 mp_pull / mp_push 一样的行为 ——
const db = new Map();
const feedback = [];
const pushSubs = [], notifyCalls = [];
let clock = Date.parse("2026-01-01T00:00:00Z");
const tick = () => new Date((clock += 1)).toISOString();
let photoGuardHits = 0, serverSkips = 0;
// 画图闸门（#142092 ⑧）：name 对上的那次手动画图，在写库之前停住，等测试 release
const photoGate = { name: null, wait: null, release: null, started: () => {}, startedP: null };
function armPhotoGate(name) {
  photoGate.name = name;
  photoGate.count = 0;
  photoGate.wait = new Promise((res) => { photoGate.release = res; });
  photoGate.startedP = new Promise((res) => { photoGate.started = res; });
}
// 照片现在的标记（跟 SQL 的 mp_photo_marker_of 一样，#142110 ②）：'none' / 'del:'||_ver（老删除 'del:legacy'）/ 有图的 _ver
function markerOfItem(it) {
  const v = (s) => s !== undefined && s !== null && String(s) !== "";
  if (!it) return "none";
  if (it.deleted) return "del:" + (it.data && v(it.data._ver) ? it.data._ver : "legacy");
  if (!it.data || (!v(it.data.path) && !v(it.data.src))) return "none";
  return v(it.data._ver) ? it.data._ver : "c:" + (it.data.path || "") + "|" + (it.data.src || "");
}
// 一批里 id 重复：整批拒（#142107）
const dupIds = (items) => { const s = new Set(); for (const x of items || []) { if (x && x.id != null) { if (s.has(x.id)) return true; s.add(x.id); } } return false; };
let dupRejects = 0;
// photo:* 写进去（包括删除）都打 _ver（#142110 ①）
const withVer = (id, data, at) => (id.startsWith("photo:") ? Object.assign({}, data, { _ver: at }) : data);
// 跟 mp_push_server 一样：带 expect 的只有标记没变才写，返回 skipped
function serverPush(items) {
  const skipped = [];
  for (const x of items) {
    if (x.expect !== undefined && x.expect !== null && x.expect !== markerOfItem(db.get(x.id))) { serverSkips++; skipped.push(x.id); continue; }
    const at = tick();
    db.set(x.id, { id: x.id, data: withVer(x.id, x.data, at), deleted: !!x.deleted, by: x.by, at });
  }
  return skipped;
}
const pushBases = [];
async function fakeSupabase(route) {
  const url = route.request().url();
  const body = JSON.parse(route.request().postData() || "{}");
  if (body.h !== H) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ message: "unknown household" }) });
  if (url.endsWith("/rpc/mp_push_sub")) { pushSubs.push(body); return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) }); }
  if (url.endsWith("/rpc/mp_feedback_add")) { feedback.push(body); return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) }); }
  // 跟 SQL 一样（小管家 #142024、#142110）：照片现在的标记；mp_push_server 带 expect 的只有标记没变才写
  // 老记录没 _ver 时按内容算（不用 updated_at，拒写会刷新它）
  if (url.endsWith("/rpc/mp_photo_marker")) return route.fulfill({ contentType: "application/json", body: JSON.stringify(markerOfItem(db.get(body.item_id))) });
  if ((url.endsWith("/rpc/mp_push_server") || url.endsWith("/rpc/mp_push")) && dupIds(body.items)) {
    dupRejects++;
    return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ code: "P0001", message: "duplicate id in batch" }) });
  }
  if (url.endsWith("/rpc/mp_push_server")) {
    const skipped = serverPush(body.items);
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, now: tick(), skipped }) });
  }
  if (url.endsWith("/rpc/mp_push")) {
    // 照片记录保护（跟 supabase/migrations/20261218_photo_record_guard.sql 同一条规则）：
    // 库里有 path 的 photo:*，不让没 path、没 src、没删的写入（旧页面的 pending）盖掉；照样刷新时间，让它拉回有效记录
    for (const x of body.items) {
      const old = db.get(x.id), nd = x.data || {};
      // 跟 SQL 一样：path 有值（看值不看键）的旧记录，没 path 的写入只有 base 正好等于库里的内容版本 _ver 才写；
      // 没 base、base 对不上都不覆盖，只刷新拉取时间（at），_ver 不变
      const val = (v) => v !== undefined && v !== null && String(v) !== "";
      // 库里有 _ver：带不带 path 都要 base 相等（过期 path 也挡）；没 _ver 的老记录只挡 path 为空的写入
      const keep = x.id.startsWith("photo:") && old && !old.deleted && old.data && val(old.data.path) && !x.deleted &&
        ((!val(nd.path) && !val(nd.src)) || (val(old.data._ver) ? (!val(x.base) || x.base !== old.data._ver) : !val(nd.path)));
      if (x.base !== undefined) pushBases.push(x.base);
      if (keep) { photoGuardHits++; db.set(x.id, Object.assign({}, old, { at: tick() })); continue; }
      const at = tick();
      db.set(x.id, { id: x.id, data: withVer(x.id, x.data, at), deleted: !!x.deleted, by: x.by, at });
    }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, now: tick() }) });
  }
  const since = body.since;
  const items = [...db.values()].filter((i) => (since ? i.at > since : !i.deleted));
  return route.fulfill({ contentType: "application/json", body: JSON.stringify({ now: tick(), items }) });
}

// 让模拟手机的「当地时间」固定在白天（10–15 点）或晚上（20–22 点），结果不受跑测试的时刻影响
function tzWithLocalHour(lo, hi) {
  const h = new Date().getUTCHours();
  for (let k = -11; k <= 14; k++) { const lh = (h + k + 24) % 24; if (lh >= lo && lh <= hi) return k >= 0 ? `Etc/GMT-${k}` : `Etc/GMT+${-k}`; }
  return "UTC";
}
const DAY_TZ = tzWithLocalHour(8, 11), NOON_TZ = tzWithLocalHour(13, 17), NIGHT_TZ = tzWithLocalHour(20, 22);
const results = [];
let lastAudio = null;
const aiCalls = { photo: [], manualPhoto: [], tts: 0, suggest: [] };
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail }); console.log((ok ? "✓ " : "✗ ") + name + (detail ? " — " + detail : "")); }

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }); // 假麦克风：录音测试用
async function phone(me, tz) {
  const ctx = await browser.newContext({ ...devices["iPhone 13"], locale: "zh-CN", permissions: ["microphone", "notifications"], timezoneId: tz || DAY_TZ });
  await ctx.route("**/rest/v1/rpc/**", fakeSupabase);
  // 假的通知服务：浏览器测试里没有真的推送服务，换成假的订阅
  await ctx.route("**/functions/v1/mp-notify", (r) => {
    const b = JSON.parse(r.request().postData() || "{}"); notifyCalls.push(b);
    return r.fulfill({ contentType: "application/json", body: JSON.stringify(b.task === "key" ? { key: "BM8UquHy02WmXbkFYJuqn6R5r9p8MvvTVvnsuj7jP_kmpH5DlVtQUUq7DM5DQubQZ6cO7mLQ81BwihblGn_KyWY" } : { sent: 1 }) });
  });
  await ctx.addInitScript(() => {
    let sub = null;
    const mk = () => ({ endpoint: "https://push.example/fake", toJSON: () => ({ endpoint: "https://push.example/fake", keys: { p256dh: "x", auth: "y" } }), unsubscribe: async () => { sub = null; return true; } });
    if (window.Notification) {
      let perm = "default";
      Object.defineProperty(Notification, "permission", { get: () => perm, configurable: true });
      Notification.requestPermission = async () => { perm = "granted"; return perm; };
    }
    if (window.PushManager) {
      PushManager.prototype.subscribe = async function () { sub = mk(); return sub; };
      PushManager.prototype.getSubscription = async function () { return sub; };
    }
  });
  await ctx.route("**/image.pollinations.ai/**", (r) => r.abort()); // 测「配不出图」时的暖色方块
  await ctx.route("**/slow.example/**", () => {}); // 一直不回的图：测「图还没来」时首页盘子还在（Vicky #149700）
  // 假的 AI：句子里带「AI测试」时假装 Qwen 听懂了；其他时候假装还没开通（走本地规则）
  await ctx.route("**/functions/v1/mp-ai", async (r) => {
    const b = JSON.parse(r.request().postData() || "{}");
    if (b.task === "intent" && /AI测试/.test(b.text || "")) {
      const day = (b.days || [])[3].split(" ")[0];
      return r.fulfill({ contentType: "application/json", body: JSON.stringify({ reply: "周几不在家，想吃卤牛肉", actions: [
        { type: "home", date: day, dish: "", on: false, level: 2, qty: "" },
        { type: "wish", date: "", dish: "卤牛肉", on: true, level: 3, qty: "" } ] }) });
    }
    // 跟正式 mp-ai 一样（#141898）：没带 cap: "path" 的旧页面生成照片一律拦住，叫它刷新
    if (b.task === "photo" && b.cap !== "path") { aiCalls.oldPhoto = (aiCalls.oldPhoto || 0) + 1; return r.fulfill({ status: 426, contentType: "application/json", body: JSON.stringify({ error: "refresh", message: "请刷新页面" }) }); }
    // #142092 ⑧：照 mp-ai 的顺序走一遍——开始时记标记 → 画（这里停住，等测试放行）→ 带 expect 写库 → 被跳过就回 409 stale。
    // 停在「写库之前」，不是只让浏览器晚收到响应
    if (b.task === "photo" && b.manual && photoGate.name === b.name) {
      aiCalls.manualPhoto.push(b.name);
      const expect = markerOfItem(db.get("photo:" + b.name));
      if (!expect) return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "marker_failed" }) });
      const path = "f0123456789abcdef01234567/gate-ai-" + (b.tag || "x") + ".jpg";
      photoGate.count = (photoGate.count || 0) + 1;
      photoGate.started();
      await photoGate.wait; // 生成中：测试在这期间手动放一张图
      const skipped = serverPush([{ id: "photo:" + b.name, data: { path, ai: true }, by: "ai", expect }]);
      if (skipped.length) return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "stale", message: "画的时候照片已经换过了，没盖上去", skipped }) });
      return r.fulfill({ contentType: "application/json", body: JSON.stringify({ path }) });
    }
    if (b.task === "photo") { (b.manual ? aiCalls.manualPhoto : aiCalls.photo).push(b.name); return r.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "photo_failed" }) }); }
    // 私有存储（#140779）：假的 sign，只签这个家目录（f 开头）下的；签出来的链接用一张内嵌小图
    if (b.task === "sign") { aiCalls.sign = (aiCalls.sign || 0) + 1; const urls = {}; (b.paths || []).filter((p) => /^f[0-9a-f]{24}\//.test(p)).forEach((p) => { urls[p] = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==#" + p; }); return r.fulfill({ contentType: "application/json", body: JSON.stringify({ urls, ttl: 21600 }) }); }
    if (b.task === "tts") { aiCalls.tts++; return r.fulfill({ contentType: "application/json", body: JSON.stringify({ url: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=" }) }); }
    if (b.task === "transcribe") {
      const wav = Buffer.from(b.audio || "", "base64");
      lastAudio = { riff: wav.slice(0, 4).toString(), wave: wav.slice(8, 12).toString(), rate: wav.length > 28 ? wav.readUInt32LE(24) : 0, bytes: wav.length, mime: b.mime };
      return r.fulfill({ contentType: "application/json", body: JSON.stringify({ text: "我周五不在家吃饭。" }) });
    }
    if (b.task === "recipe" && b.name === "酸汤肥牛") return r.fulfill({ contentType: "application/json", body: JSON.stringify({ cat: "meat", ings: ["肥牛卷 400克", "金针菇 1 把", "黄灯笼辣椒酱"], steps: ["金针菇焯水铺碗底。", "酸汤烧开下肥牛。", "浇在金针菇上。"], prep: "" }) });
    if (b.task === "suggest") {
      aiCalls.suggest.push({ style: b.style, meal: b.meal, avoid: b.avoid || [] });
      const names = { "川菜": ["水煮牛肉", "宫保鸡丁", "鱼香茄子", "回锅肉"], "粤菜": ["干炒牛河", "蜜汁叉烧", "豉汁蒸排骨", "蚝油菜心"] }[b.style] || ["酸菜炒肉丝", "香菜拌牛肉", "番茄炒蛋", "蒜蓉粉丝蒸扇贝"];
      return r.fulfill({ contentType: "application/json", body: JSON.stringify({ dishes: names.map((n) => ({ name: n, blurb: n + "很下饭", cat: "meat", ings: ["牛肉", "姜"] })) }) });
    }
    if (b.task === "recipe" && /水煮牛肉|宫保鸡丁|鱼香茄子|回锅肉|干炒牛河|蜜汁叉烧|酸菜炒肉丝|番茄炒蛋/.test(b.name)) { aiCalls.recipe = (aiCalls.recipe || 0) + 1; return r.fulfill({ contentType: "application/json", body: JSON.stringify({ cat: "meat", ings: ["牛肉 300克", "豆芽 1 把", "郫县豆瓣酱 1 勺"], steps: ["牛肉切片腌 10 分钟。", "豆芽焯水铺底。", "炒香豆瓣酱加水烧开，下肉片煮 2 分钟。"], prep: "" }) }); }
    return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "no_key" }) });
  });
  // 假的小红书导入：带 notrecipe 的链接说「不是菜谱」，其他的回一道菜
  await ctx.route("**/functions/v1/mp-import", async (r) => {
    await new Promise((res) => setTimeout(res, 700));
    const b = JSON.parse(r.request().postData() || "{}");
    aiCalls.importCap = (aiCalls.importCap || []).concat([b.cap || ""]);
    // 跟正式 mp-import 一样（#141898）：没带 cap: "path" 的旧页面一律拦住，叫它刷新
    if (b.cap !== "path") return r.fulfill({ status: 426, contentType: "application/json", body: JSON.stringify({ error: "refresh", message: "请刷新页面" }) });
    if (/notrecipe/.test(b.url || "")) return r.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "not_recipe", why: "这是探店视频" }) });
    // 跟真的一样：后台直接写进同步库；菜谱里已经有了就不动，回 same
    const r0 = { ok: true, name: "芝士牛肉卷", meal: "dinner", cat: "meat", ings: ["肥牛卷 300克", "芝士片 4片"], steps: ["肥牛卷铺平放芝士卷起来。", "平底锅小火煎 3 分钟。"], prep: "", why: "", link: "https://xhslink.com/abc", photo: "", via: "video" };
    const ex = db.get("dish:" + r0.name);
    if (ex && !ex.deleted) return r.fulfill({ contentType: "application/json", body: JSON.stringify({ ...r0, same: true, saved: false }) });
    db.set("dish:" + r0.name, { id: "dish:" + r0.name, data: { name: r0.name, meal: r0.meal, cat: r0.cat, ings: r0.ings, steps: r0.steps, order: -Math.round(Date.now() / 1000), link: r0.link, xhsAt: Date.now(), xhsBy: b.me }, deleted: false, by: b.me, at: tick() });
    return r.fulfill({ contentType: "application/json", body: JSON.stringify({ ...r0, saved: true, same: false }) });
  });
  await ctx.route("**/api.open-meteo.com/**", (r) => { // 假天气，不连外网
    const time = []; for (let i = -1; i < 9; i++) { const d = new Date(); d.setDate(d.getDate() + i); time.push(d.toISOString().slice(0, 10)); }
    r.fulfill({ contentType: "application/json", body: JSON.stringify({ daily: { time, weather_code: time.map(() => 1), temperature_2m_max: time.map(() => 18), temperature_2m_min: time.map(() => 9) } }) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/pollinations|net::ERR_FAILED|status of (50[23]|422)/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${BASE}/?h=${H}&me=${me}`);
  await page.waitForTimeout(600);
  return { page, errors, ctx };
}
// 2b 起打开 App 先到新首页；旧的「定一周 / 照着做」「我的安排 / 本周菜单」从首页链接进去
async function toWeek(p) {
  await p.click("#nav-today"); await p.waitForTimeout(120);
  await p.locator("#home-plan, #home-week").first().click(); await p.waitForTimeout(150);
}
const syncBoth = async (...pages) => { for (const p of pages) await p.evaluate(() => MPStore.syncNow()); for (const p of pages) await p.evaluate(() => MPStore.syncNow()); await pages[0].waitForTimeout(200); };

const mom = await phone("mom");
const chen = await phone("chen");
const M = mom.page, C = chen.page;

// 0. 新首页（2b）：打开 App 先到首页，一次只讲一天
check("妈妈打开 App 先到新首页", await M.locator("#view-home").isVisible() && !(await M.locator("#view-today").isVisible()));
check("家里人打开 App 也先到新首页", await C.locator("#view-home").isVisible() && !(await C.locator("#view-family").isVisible()));
check("首页顶上一排日子（7 天）+ 自己头像", (await M.locator("#home-root .hm-days button").count()) === 7 && await M.locator("#home-root .hm-me").isVisible());
check("白天打开首页默认看今天", /今天|今晚/.test(await M.locator("#home-root .hm-days button.on").innerText()), await M.locator("#home-root .hm-days button.on").innerText());
check("首页竖排标题是 一味/两味/三味/留白/趁热 之一", /一味|两味|三味|留白|趁热/.test(await M.locator("#home-root .hm-vt").innerText()), (await M.locator("#home-root .hm-vt").innerText()).replace(/\n/g, ""));
check("首页有日期全写（几月几 周几）", /[一二三四五六七八九十]+月.*周./.test(await M.locator("#home-root .hm-su").innerText()), await M.locator("#home-root .hm-su").innerText());
// 返工⑨：农历——几个固定日子核一遍（跨月、闰月、腊月），首页日期后面写农历
const lus = await M.evaluate(() => [["2026-12-18"], ["2026-02-17"], ["2025-07-25"], ["2027-01-08"]].map(([s]) => { const [y, m, d] = s.split("-").map(Number); return window.__mpLunar ? window.__mpLunar(new Date(y, m - 1, d)) : ""; }));
check("返工⑨：农历算得对（2026-12-18 冬月初十、2026-02-17 正月初一、2025-07-25 闰六月初一、2027-01-08 腊月初一）", lus.join("|") === "冬月初十|正月初一|闰六月初一|腊月初一", lus.join("|"));
check("返工⑨：首页日期后面有农历", /[正二三四五六七八九十冬腊]月[初十廿三]/.test(await M.locator("#home-root .hm-su .hm-lu").innerText()), await M.locator("#home-root .hm-su").innerText());
const hmHd = await M.locator("#home-root .hm-hd").allInnerTexts();
check("首页栏目有 谁来吃 / 近况", hmHd.some((t) => t.startsWith("谁来吃")) && hmHd.includes("近况"), hmHd.join("、"));
// 返工（Vicky #140456、Codex #140457）：说明文字拿掉；没定菜时「X还没定菜」+「选晚饭」在首屏；早餐写「选我的早餐」
const hmAll = await M.locator("#home-root").innerText();
check("返工：首页没有「按平时四人」「还没人改」「点自己的头像」「默认做」这类说明", !/按平时|还没人改|点自己的头像|默认做/.test(hmAll));
check("Vicky #142163：没定菜时空盘是原来的大盘子（不缩小），「选晚饭」压在盘子上", await M.evaluate(() => { const ep = document.querySelector("#home-root .hm-tb .hm-ep"), nd = document.querySelector("#home-root .hm-tb .hm-nodn.on-plate"), tb = document.querySelector("#home-root .hm-tb"); return !!ep && ep.getBoundingClientRect().width >= 280 && tb.getBoundingClientRect().height >= 400 && !!nd && tb.contains(nd); }), await M.evaluate(() => { const ep = document.querySelector("#home-root .hm-tb .hm-ep"); return ep ? Math.round(ep.getBoundingClientRect().width) + "px" : "无空盘"; }));
await M.screenshot({ path: `${SHOTS}/29-home-empty-big.png` });
// Vicky #149700（正式版）：妈妈选好菜后首页盘子不见了。图还没加载出来（或者一直不来）时，盘子也要在，不能是空的
{
  const d0 = await M.evaluate(() => { const t = new Date(); return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); });
  await M.evaluate((d) => {
    MPStore.put("photo:慢图测试", { src: "https://slow.example/hang.jpg", ai: true, t: Date.now() });
    MPStore.put("dinner:" + d, { dishes: ["慢图测试", "没图测试菜"] });
  }, d0);
  await M.click("#nav-today"); await M.waitForTimeout(150);
  await M.locator("#home-root .hm-days button").nth(0).click(); await M.waitForTimeout(500);
  // 量排版尺寸（offset*，不算短屏的整体缩放），跟盘子本来的宽比：高度要跟宽度差不多，不能是扁的一条
  const sizes = await M.evaluate(() => [...document.querySelectorAll("#home-root .hm-plate")].map((b) => ({ n: b.dataset.name, h: b.offsetHeight, w: b.offsetWidth, vis: (() => { const c = b.firstElementChild; return !!c && (c.tagName !== "IMG" || getComputedStyle(b, "::before").display !== "none" || c.offsetHeight > 0); })() })));
  await M.screenshot({ path: `${SHOTS}/30-home-plate-loading.png` });
  check("Vicky #149700：图还没来的菜、没照片的菜，首页盘子都看得见（有盘子大小）", sizes.length === 2 && sizes.every((s) => s.w >= 150 && s.h >= s.w * 0.9 && s.vis), JSON.stringify(sizes));
  check("Vicky #149700：首页盘子的图不用懒加载（首屏就要出）", await M.evaluate(() => [...document.querySelectorAll("#home-root .hm-plate img")].every((i) => i.loading !== "lazy")));
  await M.evaluate((d) => { MPStore.del("photo:慢图测试"); MPStore.del("dinner:" + d); }, d0); await M.waitForTimeout(150);
}
check("返工：没定菜，「今天还没定菜」和「选晚饭」在首屏", /今天还没定菜/.test(await M.locator("#home-root .hm-nodn").innerText()) && await M.evaluate(() => { const b = document.querySelector('#home-root .hm-nodn [data-act="add"]').getBoundingClientRect(); return b.bottom <= innerHeight - 90; }));
check("返工：「谁来吃」标题后写总人数，人数只说一次", /谁来吃\s*四人/.test(await M.locator("#home-root .hm-din .hm-hd").innerText()) && !/四人/.test(await M.locator("#home-root .hm-su").innerText()));
check("返工：妈妈首页早点写「选我的早餐」", /选我的早餐/.test(await M.locator("#home-root .hm-bf").innerText()) && !/改我自己的早饭/.test(hmAll));
// 返工⑩「趁热」：今晚的菜都做好了、有照片 → 整张照片渐隐，竖排标题垫纯纸色；⑧兜底：没抠过的照片不裁圆
const hotSaved = await M.evaluate(() => { const t = new Date(), d = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); const old = MPStore.get("dinner:" + d); MPStore.put("dinner:" + d, { dishes: ["红烧肉"] }); MPStore.put("done:" + d + ":dn:红烧肉", { t: Date.now() }); return { d, old }; });
await M.waitForTimeout(250);
check("返工⑩：趁热时最上面是整张成品照片，标题是「趁热」", await M.locator("#home-root .hm-fade img").isVisible() && /趁热/.test(await M.locator("#home-root .hm-fade .hm-vt").innerText()));
check("返工⑩：照片渐隐（有遮罩），标题垫纯色看得清", await M.evaluate(() => { const i = getComputedStyle(document.querySelector("#home-root .hm-fade img")), v = getComputedStyle(document.querySelector("#home-root .hm-fade .hm-vt")); return /gradient/.test(i.maskImage || i.webkitMaskImage) && v.backgroundColor !== "rgba(0, 0, 0, 0)"; }));
check("返工⑩：没抠过的成品照放在标题右边，标题底板不挡照片（Codex #141118）", await M.evaluate(() => { const v = document.querySelector("#home-root .hm-fade .hm-vt").getBoundingClientRect(), b = document.querySelector("#home-root .hm-fade .hm-fi").getBoundingClientRect(); return b.left >= v.right - 2; }));
check("返工⑩：没抠过的成品照按自己大小放，淡出沿着图片边（不撑满框，不留直边）", await M.evaluate(() => { const i = document.querySelector("#home-root .hm-fade .hm-fi img"), b = i.parentElement.getBoundingClientRect(), a = i.getBoundingClientRect(); return Math.abs(a.width - b.width) > 2 || Math.abs(a.height - b.height) > 2 || (i.naturalWidth / i.naturalHeight).toFixed(2) === (a.width / a.height).toFixed(2); }));
await M.screenshot({ path: `${SHOTS}/25-hot.png` });
await M.evaluate(({ d, old }) => { if (old) MPStore.put("dinner:" + d, old); else MPStore.del("dinner:" + d); MPStore.del("done:" + d + ":dn:红烧肉"); }, hotSaved);
await M.evaluate(({ d }) => MPStore.put("dinner:" + d, { dishes: ["红烧肉", "番茄炒蛋"] }), hotSaved); await M.waitForTimeout(200);
check("返工⑧兜底：首页盘子照片没抠过就不裁圆，整张放进去，外沿淡出", await M.evaluate(() => { const i = document.querySelector("#home-root .hm-plate img.hm-pl"); if (!i) return false; const s = getComputedStyle(i); return s.objectFit === "contain" && s.borderRadius === "0px" && /gradient/.test(s.maskImage || s.webkitMaskImage); }));
await M.evaluate(({ d, old }) => { if (old) MPStore.put("dinner:" + d, old); else MPStore.del("dinner:" + d); }, hotSaved); await M.waitForTimeout(150);
// 私有存储（#140779 ①②，代码先写）：照片记录只有 path（不含家庭密钥）→ 找 mp-ai 换临时链接再显示
await M.evaluate(() => MPStore.put("photo:番茄炒蛋", { path: "f0123456789abcdef01234567/test.jpg", ai: true, t: Date.now() }));
await M.click("#nav-menu"); await M.waitForTimeout(500);
// #141898：新页面请求生成照片、导入都带 cap: "path"；旧页面（不带）生成和导入被拦，回「请刷新页面」，不写记录
const oldTab = await mom.ctx.newPage(); await oldTab.goto(M.url()); await oldTab.waitForTimeout(400); // 另开一页当「旧页面」，它的 426 不算妈妈手机的报错
const oldReq = await oldTab.evaluate(async () => {
  const before = MPStore.list("photo:").length;
  const post = (fn, body) => fetch(window.MP_CONFIG.supabaseUrl + "/functions/v1/" + fn, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json().then((j) => ({ s: r.status, j })));
  const a = await post("mp-ai", { h: MPStore.household(), task: "photo", name: "旧页面测试菜" });
  const b = await post("mp-import", { h: MPStore.household(), url: "https://example.com/x" });
  return { a, b, same: MPStore.list("photo:").length === before };
});
check("旧页面（不带 cap）生成照片、导入都被拦，回「请刷新页面」，不写记录", oldReq.a.s === 426 && oldReq.a.j.message === "请刷新页面" && oldReq.b.s === 426 && oldReq.same, JSON.stringify(oldReq));
await oldTab.close();
check("私有存储：path 照片换成临时链接显示", await M.evaluate(() => [...document.querySelectorAll('#menu-list img[data-dish="番茄炒蛋"]')].some((i) => /#f0123456789abcdef01234567\/test\.jpg$/.test(i.src))) && (aiCalls.sign || 0) >= 1);
await M.evaluate(() => MPStore.del("photo:番茄炒蛋"));
await M.click("#nav-today"); await M.waitForTimeout(150);
// 返工：从明天进「定一周」，顶上「‹ 回首页」和所选日期；底栏首页不亮；回去还是明天
await M.locator("#home-root .hm-days button").nth(1).click(); await M.waitForTimeout(100);
await M.click("#home-plan"); await M.waitForTimeout(150);
check("返工：定一周顶上有「‹ 回首页」和所选日期（明天）", await M.locator("#wk-back-mom").isVisible() && /明天/.test(await M.locator("#wk-date-mom").innerText()), await M.locator("#wk-date-mom").innerText());
check("返工：在定一周里底栏「首页」不亮", !(await M.locator("#nav-today").getAttribute("class") || "").includes("on"));
await M.click("#wk-back-mom"); await M.waitForTimeout(150);
check("返工：「‹ 回首页」回去日期不丢", await M.locator("#view-home").isVisible() && /明/.test(await M.locator("#home-root .hm-days button.on").innerText()));
await M.locator("#home-root .hm-days button").nth(0).click(); await M.waitForTimeout(100);
check("妈妈首页有「定一周」「照着做」两个入口", await M.locator("#home-plan").isVisible() && await M.locator("#home-cook").isVisible());
check("家里人首页有「我的安排 / 本周菜单」入口，没有妈妈那两个", await C.locator("#home-week").isVisible() && (await C.locator("#home-plan, #home-cook").count()) === 0);
check("首页暖心话：妈妈和家里人各一套", (await M.locator("#home-root .hm-wm b").innerText()) !== "" && (await C.locator("#home-root .hm-wm b").innerText()) !== "");
await M.locator("#home-root .hm-days button").nth(1).click(); await M.waitForTimeout(100);
check("点日子换到那一天", /明/.test(await M.locator("#home-root .hm-days button.on").innerText()));
await M.locator("#home-root .hm-days button").nth(0).click(); await M.waitForTimeout(100);
check("今天没定菜：妈妈首页不出「＋ 添一道」，出心愿", (await M.locator('#home-root [data-act="add"]', { hasText: "添一道" }).count()) === 0 && await M.locator("#home-root .hm-wi").isVisible());
// 家里人：前一天点过早饭、这天还没点 →「同上次」一下点好
const [hmD1, hmD2] = await C.evaluate(() => { const f = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }; return [f(5), f(6)]; });
await C.evaluate(([a, b]) => { MPStore.put("bf:" + a + ":chen", { dish: "馄饨", dishes: ["馄饨", "豆浆"] }); MPStore.del("bf:" + b + ":chen"); }, [hmD1, hmD2]);
await C.locator("#home-root .hm-days button").nth(6).click(); await C.waitForTimeout(120);
const sameBtn = C.locator('#home-root [data-act="bfsame"]');
check("家里人首页早点有「同上次：…」", /同上次：馄饨、豆浆/.test(await sameBtn.innerText().catch(() => "")));
await sameBtn.click(); await C.waitForTimeout(150);
check("点「同上次」就点好这天早饭", await C.evaluate((b) => (MPStore.get("bf:" + b + ":chen")?.dishes || []).join("、"), hmD2) === "馄饨、豆浆" && (await sameBtn.count()) === 0);
await C.evaluate((b) => MPStore.del("bf:" + b + ":chen"), hmD2); await C.waitForTimeout(120);
// 2c：点早饭的单子里也有「同上次」
await C.locator('#home-root .hm-mb[data-act="bf"]').click(); await C.waitForTimeout(150);
check("2c：点早饭单子里有「同上次：…」", /同上次：馄饨、豆浆/.test(await C.locator(".sheet .bf-same").innerText().catch(() => "")));
check("2c：「今天不吃」改叫「这天不吃」", /这天不吃/.test(await C.locator(".sheet .bf-special").innerText()));
await C.locator(".sheet .bf-same").click(); await C.waitForTimeout(150);
check("2c：单子里点「同上次」就定好", await C.evaluate((b) => (MPStore.get("bf:" + b + ":chen")?.dishes || []).join("、"), hmD2) === "馄饨、豆浆");
// Codex #140112：选「这天不吃」→ 卡片写「这天不吃」，提示和近况只写「不吃」，哪儿都不出「今天不吃」
await C.locator('#home-root .hm-mb[data-act="bf"]').click(); await C.waitForTimeout(150);
await C.locator(".sheet .bf-special button", { hasText: "这天不吃" }).click(); await C.waitForTimeout(200);
check("选「这天不吃」：首页卡片写「这天不吃」", /这天不吃/.test(await C.locator("#home-root .hm-mb").innerText()));
check("选「这天不吃」：提示和近况只写「不吃」，没有「今天不吃」", !/今天不吃/.test(await C.locator("#toast").innerText()) && /早饭：不吃/.test(await C.locator("#toast").innerText()) && !/今天不吃/.test(await C.locator("#home-root").innerText()), await C.locator("#toast").innerText());
await toWeek(C); await C.waitForTimeout(100);
const bfWasOpen = await C.locator("#fam-breakfast").isVisible();
if (!bfWasOpen) await C.click("#fam-bf-toggle");
check("选「这天不吃」：我的安排里也不写「今天不吃」", !/今天不吃/.test(await C.locator("#fam-breakfast").innerText()) && /不吃/.test(await C.locator("#fam-breakfast").innerText()));
if (!bfWasOpen) await C.click("#fam-bf-toggle");
// Codex #140147：上一版存下的老近况「后天早饭：今天不吃」，显示时也只写「不吃」，存的不动
await C.evaluate(() => MPStore.put("log:" + (Date.now() + 5000) + "-old", { t: Date.now() + 5000, who: "chen", text: "定了后天早饭：今天不吃" }));
await C.click("#nav-today"); await C.waitForTimeout(200);
const histTxt = await C.locator("#home-root .history-box").innerText();
check("老近况「早饭：今天不吃」显示成「早饭：不吃」，存的不动", /后天早饭：不吃/.test(histTxt) && !/今天不吃/.test(histTxt) && await C.evaluate(() => MPStore.list("log:").some((x) => x.data.text === "定了后天早饭：今天不吃")), histTxt.replace(/\n/g, " ").slice(0, 80));
await C.click("#nav-today"); await C.waitForTimeout(120);
await C.evaluate((b) => MPStore.del("bf:" + b + ":chen"), hmD2);
await C.locator("#home-root .hm-days button").nth(0).click(); await C.waitForTimeout(100);
await M.click("#home-plan"); await M.waitForTimeout(150);
await C.click("#home-week"); await C.waitForTimeout(150);

// 1. 妈妈屏顶部两个大按钮，手动切换
check("妈妈屏有「定计划 / 照着做」两个按钮", (await M.locator("#tab-plan").isVisible()) && (await M.locator("#tab-cook").isVisible()));
await M.click("#tab-cook");
check("点「照着做」切到做饭页", await M.locator("#cook-area").isVisible() && !(await M.locator("#plan-area").isVisible()));
await M.click("#tab-plan");
check("点「定计划」切回来", await M.locator("#plan-area").isVisible());

// 起步菜谱已放进同步库
await syncBoth(M, C);
check("起步菜谱写进同步库（一次）", db.has("meta:seeded") && db.has("dish:乌冬面") && db.has("dish:清蒸鲈鱼"));

// 妈妈屏：「周几」在「妈妈定晚饭」里面，不在最上面
check("妈妈屏「周几」在「妈妈定晚饭」那块里", await M.evaluate(() => document.getElementById("day-strip").closest(".sec").innerText.includes("哪天吃什么")));
const bfBox = await M.locator("#breakfast").boundingBox();
const dnBox = await M.locator("#dinner-plan").boundingBox();
check("定计划：早饭是晚饭上面的一小条，不放照片", await M.locator("#breakfast").isVisible() && (await M.locator("#breakfast .bs-line").count()) === 1 && /× 4/.test(await M.locator("#breakfast").innerText()) && (await M.locator("#breakfast img").count()) === 0 && bfBox.height < 230 && bfBox.y < dnBox.y, Math.round(bfBox.height) + "px");
check("早饭：点了一样的合成一行", /鸡蛋三明治 × 4/.test(await M.locator("#breakfast").innerText()) && !/🥣/.test(await M.content()));
const bfNames = await M.locator("#breakfast .bs-who").first().innerText();
check("按人排：Vicky、小陈在前", bfNames === "Vicky、小陈、爸爸、妈妈", bfNames);
// 妈妈只能换自己的早饭
check("妈妈屏早饭只能换自己的（一个「换我的」）", (await M.locator("#breakfast button").count()) === 1);
check("白天打开「定计划」，默认是今天", /今天/.test(await M.locator("#day-strip .day-big .db-rel").innerText()) && !(await M.locator("#day-strip .day-big.not-today").count()));
await M.locator("#day-strip .day-chip").nth(1).click(); await M.waitForTimeout(100); // 明天
await M.locator("#day-strip").screenshot({ path: `${SHOTS}/15-not-today.png` });
check("看的不是今天：大标题写明「看的不是今天」", /看的不是今天/.test(await M.locator("#day-strip .day-big").innerText()));
await M.locator("#breakfast button").click();
await M.locator(".sheet .pick-card", { hasText: "蒸饺" }).click();
await M.locator(".sheet .sheet-cta").first().click();
await M.waitForTimeout(150);
check("妈妈换好自己的早饭", /蒸饺/.test(await M.locator("#breakfast").innerText()));

check("日期下面有天气", /天气：/.test(await M.locator("#plan-meta").innerText()));

// 3. 妈妈屏谁在家：只显示，不能点；都在家写「都在家吃饭」
check("都在家时写「都在家吃饭」", /都在家吃饭/.test(await M.locator("#people").innerText()));
check("妈妈屏谁在家没有按钮", (await M.locator("#people button").count()) === 0);
check("没有写「4人吃饭」", !/4\s*人吃饭/.test(await M.locator("#people").innerText()));
await M.screenshot({ path: `${SHOTS}/01-mom-plan.png` });

// 4. 家里人屏：逐天点早饭，没有绿色批量按钮；有本周菜单 tab 和买菜
check("小陈打开就是家里人那屏", await C.locator("#view-family").isVisible());
check("没有「一次点好几天」批量按钮", !(await C.content()).includes("一次点好几天"));
check("家里人屏第一行是「在家吃饭」", await C.evaluate(() => document.querySelector("#family-main .sum-row").innerText.includes("在家吃饭")));
check("在不在家：默认都在家，一行", /这几天都在/.test(await C.locator("#sum-home-val").innerText()) && (await C.locator("#fam-home .home-day").count()) === 0);
await C.click("#sum-home-btn"); await C.waitForTimeout(100);
check("在不在家：展开后 7 天都能点", (await C.locator("#fam-home .home-day").count()) === 7);
check("我的早饭默认折起来", !(await C.locator("#fam-breakfast").isVisible()));
await C.click("#fam-bf-toggle");
check("早饭按天一排排列（7 天）", (await C.locator("#fam-breakfast .d-row").count()) === 7);
await C.locator("#fam-breakfast .d-row").nth(0).locator("button").click();
await C.locator(".sheet .pick-card", { hasText: "馄饨" }).click();
check("选上的早饭有绿框和「✓ 选了」", /选了/.test(await C.locator(".sheet .pick-card.picked").innerText()));
await C.locator(".sheet .sheet-cta").first().click();
await C.waitForTimeout(120);
check("点好就定好今天早饭", /馄饨/.test(await C.locator("#fam-breakfast .d-row").nth(0).innerText()));
// 早饭能点好几样（后天：豆浆 + 烧卖）
await C.locator("#fam-breakfast .d-row").nth(2).locator("button").click();
await C.locator(".sheet .pick-card", { hasText: "豆浆" }).click();
await C.locator(".sheet .pick-card", { hasText: "烧卖" }).click();
check("一次能选好几样", (await C.locator(".sheet .pick-card.picked").count()) === 2 && /豆浆、烧卖/.test(await C.locator(".sheet .sheet-cta").first().innerText()));
await C.locator(".sheet .note-toggle").click();
await C.fill(".sheet .note-field input", "豆浆不要太甜");
await C.locator(".sheet .sheet-cta").first().click();
await C.waitForTimeout(120);
check("我的早饭里写着两样", /豆浆、烧卖/.test(await C.locator("#fam-breakfast .d-row").nth(2).innerText()));
check("早饭备注显示在自己那一行", /豆浆不要太甜/.test(await C.locator("#fam-breakfast .d-row").nth(2).innerText()));
check("有「本周菜单」页签", /本周菜单/.test(await C.locator("#dtab-menu").innerText()));
check("家里人版没有 1 2 3 编号", !/[0-9] · /.test(await C.locator("#family-main").innerText()));
check("家里人版样式和妈妈版统一：页签在最上面、日期下面有节气暖心话", await C.evaluate(() => { const sc = document.querySelector("#view-family .screen-scroll"); const f = sc.firstElementChild; return (f.classList.contains("switch") || (f.classList.contains("wk-top") && f.nextElementSibling.classList.contains("switch"))) && !!document.querySelector("#fam-meta .dm-warm"); }));
await C.click("#dtab-menu");
await C.waitForTimeout(150);
check("本周菜单里能选周几看妈妈做什么，默认今天", (await C.locator("#fam-day-strip .day-chip").count()) === 7 && /今天/.test(await C.locator("#fam-day-strip .day-chip.on").innerText()));
const tm = await C.locator("#fam-today-menu").innerText();
check("本周菜单：晚饭在上，早饭只显示自己的，别人的折起来", /晚饭/.test(tm) && /我的早饭/.test(tm) && /其他人的早饭（\d 份）/.test(tm) && !/妈妈的/.test(tm), tm.replace(/\n/g, " ").slice(0, 120));
await C.screenshot({ path: `${SHOTS}/02b-family-today.png` });
await C.click("#dtab-order");
check("底部有「买菜」", await C.locator("#nav-buy").isVisible());
// 小陈明天不在家（早饭、晚饭两个按钮都点）
check("在不在家：每天早饭、晚饭分开两个按钮", (await C.locator("#fam-home .home-day").nth(1).locator(".hm-btn").count()) === 2);
await C.locator("#fam-home .home-day").nth(1).locator(".hm-btn").nth(0).click();
await C.waitForTimeout(150);
await C.locator("#fam-home .home-day").nth(1).locator(".hm-btn").nth(1).click();
await C.waitForTimeout(150);
check("点一下就改成明天不在家", /明天不在家/.test(await C.locator("#sum-home-val").innerText()) && (await C.locator("#fam-home .home-day").nth(1).locator(".hm-btn.off").count()) === 2);
// 大后天只是早饭不在家：晚饭照样在家
await C.locator("#fam-home .home-day").nth(5).locator(".hm-btn").nth(0).click();
await C.waitForTimeout(150);
check("只点早饭：写「…早饭不在家」，晚饭还在家", /早饭不在家/.test(await C.locator("#sum-home-val").innerText()) && (await C.locator("#fam-home .home-day").nth(5).locator(".hm-btn.off").count()) === 1);
await C.locator("#fam-home").scrollIntoViewIfNeeded(); await C.screenshot({ path: `${SHOTS}/02c-home-split.png` });
// 2c：「长期不吃早饭」总开关拿掉了；以前存的关也不再算
check("2c：没有「我吃早饭」总开关", (await C.locator("#fam-bf-switch .switch-btn, .bf-switch").count()) === 0);
await C.evaluate(() => MPStore.put("bfoff:chen", { v: true })); await C.waitForTimeout(150);
check("2c：以前关过早饭的，也照常点早饭", !/不吃早饭/.test(await C.locator("#sum-bf-sub").innerText()), await C.locator("#sum-bf-sub").innerText());
await C.evaluate(() => MPStore.del("bfoff:chen")); await C.waitForTimeout(100);
// 小陈点想吃：红烧肉 · 超想吃
await C.click("#fam-order-btn");
await C.locator(".sheet .pick-card", { hasText: "红烧肉" }).click();
await C.waitForTimeout(120);
check("备注平时收着，只有一个「加个备注」", (await C.locator(".sheet .note-field input").isVisible()) === false && /加个备注/.test(await C.locator(".sheet .note-toggle").innerText()));
await C.locator(".sheet .note-toggle").click();
await C.fill(".sheet .note-field input", "少放糖");
await C.screenshot({ path: `${SHOTS}/02d-wish-note.png` });
await C.locator(".sheet .crave-btn.lv3").click();
await C.waitForTimeout(150);
check("想吃带程度标签", /超想吃/.test(await C.locator("#fam-wishes").innerText()));
check("想吃带备注", /少放糖/.test(await C.locator("#fam-wishes").innerText()));
// 已经点了的菜：回头改备注
await C.locator("#fam-wishes .chip .note-btn").first().click();
await C.fill(".sheet .add-input", "少放糖多点肉");
await C.locator(".sheet .sheet-cta").click();
await C.waitForTimeout(150);
check("已经点的菜能回头改备注", /少放糖多点肉/.test(await C.locator("#fam-wishes").innerText()));
await C.locator("#fam-wishes").scrollIntoViewIfNeeded(); await C.screenshot({ path: `${SHOTS}/02e-wish-note-edit.png` });
// 加客人：2b 起在首页「谁来吃」里；默认折叠，展开默认选周六
await C.click("#nav-today"); await C.waitForTimeout(150);
check("「有客来」在首页「谁来吃」里", await C.locator("#home-root #hm-guest-slot #guest-fold-btn").isVisible());
check("加客人默认折叠", !(await C.locator("#guest-body").isVisible()));
const satIdx = await C.evaluate(() => { for (let i = 0; i < 7; i++) { const d = new Date(); d.setDate(d.getDate() + i); if (d.getDay() === 6) return i; } return 1; });
await C.locator("#home-root .hm-days button").nth(satIdx).click(); await C.waitForTimeout(120);
await C.click("#guest-fold-btn");
check("首页看周六时点「有客来」，默认就是周六", /周六/.test(await C.locator("#guest-day-row .g-day-btn.on").innerText()));
await C.fill("#guest-name", "姑姑一家");
await C.click("#guest-add-btn");
// 改客人（Codex #140025）：点首页那行「改」→ 原值填回、按钮「保存修改」→ 存回同一条，不多出一条
await C.click("#guest-fold-btn"); await C.waitForTimeout(100); // 先收起
const gRows = () => C.evaluate(() => MPStore.list("guest:").filter((x) => x.data.label === "姑姑一家" && !x.data.deleted).map((x) => x.data.count));
const gOrig = (await gRows())[0];
await C.locator("#home-root .hm-g", { hasText: "姑姑一家" }).click(); await C.waitForTimeout(150);
check("点客人那行「改」：名字填回、按钮变「保存修改」", (await C.inputValue("#guest-name")) === "姑姑一家" && /保存修改/.test(await C.locator("#guest-add-btn").innerText()) && /周六/.test(await C.locator("#guest-day-row .g-day-btn.on").innerText()));
await C.locator("#guest-count-row .g-count-btn", { hasText: "1 位" }).click();
await C.click("#guest-add-btn"); await C.waitForTimeout(150);
const gAfter = await gRows();
check("改完只剩一条，人数换成新的", gAfter.length === 1 && gAfter[0] === 1, JSON.stringify(gAfter));
const homeN = await C.locator("#home-root .hm-avs .hm-av:not(.off)").count(), whoTxt = await C.locator("#home-root .hm-din .hm-hd").innerText();
check("改完谁来吃总数对（在家的 + 1 位客人）", whoTxt.includes("零一二三四五六七八九十"[homeN + 1] + "人"), whoTxt.replace(/\n/g, " "));
check("改完按钮回到「＋ 加上客人」", /加上客人/.test(await C.locator("#guest-add-btn").innerText()));
await C.locator("#home-root .hm-g", { hasText: "姑姑一家" }).click(); await C.waitForTimeout(120);
await C.locator("#guest-count-row .g-count-btn", { hasText: gOrig + " 位" }).click();
await C.click("#guest-add-btn"); await C.waitForTimeout(150);
await C.screenshot({ path: `${SHOTS}/02-family.png` });

// 同步：小陈的改动出现在妈妈手机上
await syncBoth(C, M);
await M.locator("#day-strip .day-chip").nth(1).click(); // 明天
const people = await M.locator("#people").innerText();
check("同步：妈妈看到小陈明天不在家", /小陈.*不在家/.test(people), people.replace(/\n/g, " "));
check("同步：妈妈看到小陈超想吃红烧肉", /红烧肉/.test(await M.locator("#wishes").innerText()));
check("同步：妈妈看到想吃的备注", /少放糖/.test(await M.locator("#wishes").innerText()));
await M.locator("#day-strip .day-chip").nth(5).click(); // 第 6 天：小陈早饭不在家、晚饭在家
await M.waitForTimeout(300);
{ const pt = await M.locator("#people").innerText(), ab = await M.locator("#people .away-banner").innerText().catch(() => "（没有 away-banner）");
  // 晚饭那句：没客人写「都在家吃」；前面别的测试可能在同一天加过客人（看跑测试是星期几），那就写「晚上 N 人吃饭」
  check("定计划总结写谁早饭不在家（反馈 #36）", /小陈.*早饭不在家/.test(ab) && (/都在家吃/.test(pt) || /晚上 \d+ 人吃饭/.test(pt)) && !/小陈.*晚饭不在家/.test(pt), (ab + " | " + pt).replace(/\n/g, " ").slice(0, 200)); }
await M.screenshot({ path: path.join(SHOTS, "fb36.png"), fullPage: true });
const p2 = await M.locator("#people").innerText(), b2 = await M.locator("#breakfast").innerText();
check("同步：第 6 天小陈晚饭在家，早饭那条写小陈不在家", !/小陈不在家/.test(p2) && /不在家\s*小陈/.test(b2), p2.replace(/\n/g, " ") + " | " + b2.replace(/\n/g, " "));
await M.locator("#day-strip .day-chip").nth(1).click();
check("同步：家里动态有小陈的记录", /小陈/.test(await M.locator("#view-today .history-box").innerText()));

// 2. 定计划能定整周（今天 + 其他天）
await M.locator("#day-strip .day-chip").nth(0).click();
await M.locator("#dinner-plan .plan-empty").click();
await M.locator(".sheet .pick-card", { hasText: "红烧肉" }).first().click();
await M.waitForTimeout(120);
await M.locator("#day-strip .day-chip").nth(3).click();
await M.locator("#dinner-plan .plan-empty").click();
await M.locator(".sheet .pick-card", { hasText: "清蒸鲈鱼" }).first().click();
await M.waitForTimeout(120);
await M.locator("#dinner-plan .add-dish").click();
await M.locator(".sheet .pick-card", { hasText: "青菜汤" }).first().click();
await M.waitForTimeout(120);
const wishTxt = await M.locator("#wishes").innerText();
check("想吃的菜排进晚饭后标「已安排」", /红烧肉[\s\S]*已安排 · 今天/.test(wishTxt), wishTxt.replace(/\n/g, " ").slice(0, 80));
check("想吃里 Vicky、小陈排在前面", (wishTxt.indexOf("爸爸") === -1 || (wishTxt.indexOf("Vicky") < wishTxt.indexOf("爸爸") && wishTxt.indexOf("小陈") < wishTxt.indexOf("爸爸"))));
check("页签下面没有重复的小标签", (await M.locator("#plan-area .day-when").count()) === 0 && (await C.locator("#fam-when").count()) === 0);
const decided = await M.locator("#day-strip .day-chip .dc-st.ok").count();
check("一周里定了好几天的晚饭", decided === 2, decided + " 天");
check("一顿能定好几道（妈妈自己决定）", (await M.locator("#dinner-plan .dish-row").count()) === 2);
// 照着做：只看今天，大图大名，做好了 → 从最近想吃拿掉
check("妈妈一打开 App（还在定计划）就提前准备声音", aiCalls.tts >= 1, aiCalls.tts + " 次");
await M.click("#tab-cook");
await M.waitForTimeout(2200);
const ttsBefore = aiCalls.tts;
check("一打开照着做就提前准备好声音", ttsBefore >= 1, ttsBefore + " 次");
await M.click("#read-btn"); await M.waitForTimeout(500);
check("点「读给我听」直接用准备好的，不用再等", aiCalls.tts === ttsBefore, aiCalls.tts + " 次");
check("读给我听：先请 Qwen 真人声音", aiCalls.tts >= 1 && /今天在家吃饭/.test(await M.locator("#read-panel").innerText()));
// 声音还没准备好（刚换了别的日子）：马上用手机自带的声音读，不让妈妈等
await M.click("#read-btn"); await M.waitForTimeout(100); // 先停掉上一次
await M.evaluate(() => { window.__spoke = 0; window.speechSynthesis.speak = () => { window.__spoke++; }; });
await M.locator("#cook-strip .day-chip").nth(3).click();
const ttsMid = aiCalls.tts;
await M.click("#read-btn"); await M.waitForTimeout(400);
check("声音还没准备好：马上用手机声音读，不等", await M.evaluate(() => window.__spoke) === 1);
await M.waitForTimeout(600);
check("同时在后台准备真人声音，下次用", aiCalls.tts > ttsMid, (aiCalls.tts - ttsMid) + " 次");
await M.click("#read-btn"); await M.waitForTimeout(100);
await syncBoth(M, C);
await M.locator("#cook-strip .day-chip").nth(2).click(); await M.waitForTimeout(150);
const tmrMorning = await M.locator("#morning").innerText();
check("照着做：早饭备注妈妈看得到", /豆浆不要太甜/.test(tmrMorning), tmrMorning.replace(/\n/g, " ").slice(0, 160));
check("照着做：点了两样早饭，两样都列出来、写谁要吃", /豆浆/.test(tmrMorning) && /烧卖/.test(tmrMorning) && /小陈要吃/.test(tmrMorning), tmrMorning.replace(/\n/g, " ").slice(0, 120));
await M.locator("#cook-strip .day-chip").nth(0).click(); await M.waitForTimeout(150);
check("照着做能看一整周（7 天），默认今天", (await M.locator("#cook-strip .day-chip").count()) === 7 && /今天/.test(await M.locator("#cook-strip .day-chip.on").innerText()));
// 等大块画好、写着「今天」再量（之前偶发失败疑似是量早了）
await M.waitForFunction(() => { const b = document.querySelector("#cook-strip .day-big"); return b && /今天/.test(b.innerText) && b.getBoundingClientRect().width > 0; }, null, { timeout: 3000 }).catch(() => {});
const bigBox = await M.locator("#cook-strip .day-big").boundingBox(), smallBox = await M.locator("#cook-strip .day-chip").first().boundingBox();
const bigTxt = await M.locator("#cook-strip .day-big").innerText().catch(() => "");
check("照着做：正在看的那天是大块，其他天小块", bigBox && smallBox && bigBox.width > smallBox.width * 2 && /今天/.test(bigTxt), JSON.stringify({ big: bigBox && Math.round(bigBox.width), small: smallBox && Math.round(smallBox.width), txt: bigTxt.replace(/\n/g, " ").slice(0, 30) }));
check("日子不用横着滑也全看得到", await M.evaluate(() => { const g = document.querySelector("#cook-strip .day-grid"); return g.scrollWidth <= g.clientWidth + 1; }));
check("照着做里有今天的红烧肉", /红烧肉/.test(await M.locator("#morning").innerText()));
check("照着做里有今天的早饭（小陈的馄饨）", /馄饨/.test(await M.locator("#morning").innerText()));
check("没点早饭的人默认鸡蛋三明治", /鸡蛋三明治/.test(await M.locator("#morning").innerText()));
const bfCards = await M.locator("#morning .m-card").first().locator(".m-dish").allInnerTexts();
check("2c：照着做的早饭没有「热好了」", !/热好了/.test(await M.locator("#view-today").innerText()));
check("2c：定计划没有「随便挑一道」", (await M.locator(".random-link, .random-btn").count()) === 0);
check("照着做：一样的早饭合并成一张，写谁要吃", bfCards.length === 2 && bfCards.some((t) => /鸡蛋三明治 × 3 份/.test(t) && /要吃/.test(t)), bfCards.map((t) => t.replace(/\n/g, " ")).join(" | "));
await M.screenshot({ path: `${SHOTS}/03-mom-cook.png` });
await M.locator(".m-dish", { hasText: "红烧肉" }).locator(".done-btn").click();
await M.click("#tab-plan");
check("做好了 → 从最近想吃拿掉", !/红烧肉/.test(await M.locator("#wishes").innerText()));
await syncBoth(M, C);
check("同步：小陈那边的想吃也没了", !/红烧肉/.test(await C.locator("#fam-wishes").innerText()));

// 客人：妈妈屏只有那天才显示
let guestDayIdx = await M.evaluate(() => { const ds = []; for (let i = 0; i < 7; i++) { const d = new Date(); d.setDate(d.getDate() + i); ds.push(d.getDay()); } return ds.indexOf(6); });
await M.locator("#day-strip .day-chip").nth(guestDayIdx === 0 ? 1 : 0).click();
check("没客人那天妈妈屏不显示客人", !(await M.locator("#guests-mom").isVisible()));
await M.locator("#day-strip .day-chip").nth(guestDayIdx).click();
check("客人那天妈妈屏显示客人", /姑姑一家/.test(await M.locator("#guests-mom").innerText()));

// 5. 菜谱：按「鱼」找；每道菜点得进做法
await M.click("#nav-menu");
// 返工⑤：菜谱照 mock——首屏直接看到菜图；加菜、导入、帮想菜收进一个「＋」
check("返工⑤：菜谱首屏看得到菜图，三个大按钮收进「＋」", !(await M.locator("#menu-add-btn").isVisible()) && await M.locator("#menu-plus").isVisible() && await M.evaluate(() => { const r = document.querySelector("#menu-list .menu-row img, #menu-list .menu-row .dish-tile"); return !!r && r.getBoundingClientRect().top < innerHeight - 100; }));
await M.click("#menu-plus");
check("返工⑤：点「＋」出来加菜、帮想菜、贴链接", await M.locator("#menu-add-btn").isVisible() && await M.locator("#menu-rec-btn").isVisible() && await M.locator("#menu-link-btn").isVisible());
await M.click("#menu-plus");
await M.fill("#menu-q", "红烧"); await M.waitForTimeout(100);
const qNames = await M.locator("#menu-list .menu-row .mn-name").allInnerTexts();
check("返工⑤：「找一道菜」边打边筛", qNames.length > 0 && qNames.every((t) => /红烧/.test(t)), qNames.join("/").replace(/\n/g, " "));
// Codex #140675：先选了分类再搜，也查全菜谱，不会在某一类里没找到就引导重复建菜
await M.locator("#view-menu .filter-chip", { hasText: "猪肉" }).click();
await M.fill("#menu-q", "番茄炒蛋"); await M.waitForTimeout(100);
check("返工⑤：选了「猪肉」再搜「番茄炒蛋」也找得到（搜索查全菜谱）", (await M.locator("#menu-list .menu-row", { hasText: "番茄炒蛋" }).count()) === 1 && !/添一道/.test(await M.locator("#menu-list").innerText()));
await M.fill("#menu-q", "没这道菜"); await M.waitForTimeout(100);
check("返工⑤：全菜谱都没有才建议加新菜", /整本菜谱里都没有/.test(await M.locator("#menu-list").innerText()));
await M.locator("#view-menu .filter-chip", { hasText: "全部" }).click();
await M.fill("#menu-q", ""); await M.waitForTimeout(100);
check("返工⑤：格子里没有上移下移、删掉（手动排菜谱不要了；删掉在做法页里）", (await M.locator("#menu-list .ord-btn, #menu-list .danger").count()) === 0);
await M.screenshot({ path: `${SHOTS}/24-menu.png` });
check("菜谱分早饭 / 晚饭两个页签", (await M.locator("#menu-tabs button").count()) === 2 && /晚饭/.test(await M.locator("#menu-tabs button.on").innerText()));
await M.locator("#menu-tabs button", { hasText: "早饭" }).click();
check("早饭页签只有早饭菜", /乌冬面/.test(await M.locator("#menu-list").innerText()) && !/红烧肉/.test(await M.locator("#menu-list").innerText()));
await M.locator("#menu-tabs button", { hasText: "晚饭" }).click();
await M.locator(".filter-chip", { hasText: "鱼" }).click();
const fishText = await M.locator("#menu-list").innerText();
check("点「鱼」列出鱼的做法", ["清蒸鲈鱼", "红烧带鱼", "松鼠桂鱼", "鱼头豆腐汤"].every((n) => fishText.includes(n)) && !fishText.includes("红烧肉"));
await M.locator(".menu-row", { hasText: "红烧带鱼" }).locator(".mn-name").click();
const recBtns = await M.locator(".sheet .rec-grid .mini-btn").allInnerTexts();
check("做法页下面的小按钮：先改内容再改照片，两个一排", /改早晚饭、配料做法/.test(recBtns[0]) && /写详细点/.test(recBtns[1]) && /换照片/.test(recBtns[2]), recBtns.join(" | "));
// Codex #140675：做法页首屏就有关闭；主操作（定哪几天）在上面；改菜、换图、删除收进「更多」
check("做法页顶上常驻「关闭」，首屏看得到", await M.locator(".sheet .rec-close").isVisible() && await M.evaluate(() => document.querySelector(".sheet .rec-close").getBoundingClientRect().top < innerHeight / 2));
check("做法页：定哪几天在配料上面；改菜换图删除收在「更多」里", await M.evaluate(() => { const s = document.querySelector(".sheet"); const days = s.querySelector(".g-day-row"), ing = s.querySelector(".ing-list"); return !!days && !!ing && (days.compareDocumentPosition(ing) & 4) > 0; }) && !(await M.locator(".sheet .rec-grid").isVisible()) && await M.locator(".sheet .rec-more").isVisible());
check("做法页按钮不带表情", !/[✏️✨📷🎨📕🍽]/u.test(await M.locator(".sheet").innerText()));
check("按钮写「返回」不写「回去」", !/回去/.test(await M.locator(".sheet").innerText()) && /返回/.test(await M.locator(".sheet").innerText()));
check("点菜名打开做法（配料 + 步骤）", (await M.locator(".sheet .ing-list li").count()) > 2 && /怎么做/.test(await M.locator(".sheet").innerText()));
check("做法页有 7 天可以选", (await M.locator(".sheet .g-day-btn").count()) === 7);
await M.locator(".sheet .g-day-btn").nth(4).click(); await M.waitForTimeout(200);
await M.locator(".sheet .g-day-btn").nth(5).click(); await M.waitForTimeout(200);
check("做法页一次定进好几天", (await M.locator(".sheet .g-day-btn.on").count()) === 2 && /红烧带鱼/.test(await M.evaluate(() => JSON.stringify([4, 5].map((i) => { const d = new Date(); d.setDate(d.getDate() + i); const iso = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); return MPStore.get("dinner:" + iso); })))));
await M.screenshot({ path: `${SHOTS}/04-recipe.png` });
await M.locator(".sheet .sheet-close").last().click();
await M.locator(".filter-chip", { hasText: "猪肉" }).click();
const porkText = await M.locator("#menu-list").innerText();
check("「猪肉」里有红烧肉，没有混进鱼", porkText.includes("红烧肉") && !porkText.includes("清蒸鲈鱼"));
await M.locator(".filter-chip", { hasText: "青菜" }).click();
const leafyText = await M.locator("#menu-list").innerText();
check("「青菜」和瓜果分开：有青菜汤，没有番茄炒蛋", leafyText.includes("青菜汤") && !leafyText.includes("番茄炒蛋"));
const chips = await M.locator(".filter-chip").allInnerTexts();
check("分类有鸡鸭、虾蟹这些（不再全塞进「肉」）", chips.some((c) => /瓜果/.test(c)) && !chips.some((c) => /^🥩 肉$/.test(c.trim())), chips.join(" "));
await M.locator(".filter-chip", { hasText: "全部" }).click();
await M.waitForTimeout(300);
const pork = M.locator(".menu-row", { hasText: "红烧肉" }).locator("img.dish-photo");
check("自带实拍照片：红烧肉显示照片", (await pork.count()) === 1 && /photos\/braised-pork\.jpg$/.test(await pork.getAttribute("src")));
const loaded = await M.evaluate(async () => Promise.all(Object.values(window.MP_PHOTOS).map(async (p) => {
  try { const r = await fetch(p.file); const b = await createImageBitmap(await r.blob()); return r.ok && b.width >= 300; } catch (e) { return false; }
})));
check("每张自带照片都能打开", loaded.length >= 20 && loaded.every(Boolean), loaded.filter(Boolean).length + "/" + loaded.length + " 张");
const brokenNames = await M.evaluate(() => Object.entries(window.MP_PHOTOS).filter(([n, p]) => !p.file || !p.author || !p.license).map(([n]) => n));
check("每张自带照片都有作者和授权", brokenNames.length === 0, brokenNames.join(","));
check("没有自带照片、也配不出图的菜显示暖色方块（不留破图）", (await M.locator(".menu-row", { hasText: "红烧带鱼" }).locator(".dish-tile").count()) === 1 || "红烧带鱼" in (await M.evaluate(() => window.MP_PHOTOS)));

// 7. 说话按钮：在底部导航右边，妈妈屏各页都可见（2d）
for (const v of ["today", "album", "menu", "buy"]) {
  await M.click("#nav-" + v);
  check("说话按钮在妈妈屏「" + v + "」页可见", await M.locator(".bottom-nav #voice-fab").isVisible());
}
await M.click("#nav-today"); await M.locator("#home-root .hm-me").click(); await M.waitForTimeout(100);
check("2d：「我的」从首页右上角头像进，说话按钮也在", await M.locator("#view-profile").isVisible() && await M.locator("#voice-fab").isVisible());
check("家里人屏也有说话按钮", await C.locator("#voice-fab").isVisible() && /说话/.test(await C.locator("#voice-fab").getAttribute("aria-label")));
// 2d：底部四个入口：首页、回望、菜谱、买菜（没有「我的」）
const navTxt = (await M.locator(".bottom-nav .nv-pill button").allInnerTexts()).map((t) => t.replace(/\d+/g, "").trim()); // 买菜上有角标数字
check("2d：底部四个入口 首页/回望/菜谱/买菜", navTxt.join("/") === "首页/回望/菜谱/买菜", navTxt.join("/"));
// 2d：回望——封面《家常》，能左右翻，一周食单、一天一页、封底
await M.evaluate(() => { const f = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }; MPStore.put("dinner:" + f(2), { dishes: ["红烧肉", "番茄炒蛋"] }); MPStore.put("dinner:" + f(1), { dishes: ["莲藕玉米排骨汤"] }); });
await M.click("#nav-album"); await M.waitForTimeout(200);
const alPages = await M.locator("#album-mg .pg").count();
check("2d：回望打开是封面《家常》", /家常/.test(await M.locator("#album-mg .pg.cv h1").innerText()) && (await M.locator("#album-pn").innerText()) === "1");
check("2d：回望有封面、一周食单、每天一页、封底", alPages >= 5 && /一周食单/.test(await M.locator("#album-mg .wk7").innerText()) && /红烧肉/.test(await M.locator("#album-mg .wk7").innerText()) && /下周，再开饭/.test(await M.locator("#album-mg .bk").innerText()), alPages + " 页");
check("2d：这周有汤，封面写「宜炖汤」", /宜炖汤/.test(await M.locator("#album-mg .cv .vt1").innerText()));
await M.locator("#album-mg .nxp").click(); await M.waitForTimeout(150);
check("2d：点右边翻到下一页", (await M.locator("#album-pn").innerText()) === "2" && (await M.locator("#album-mg .pg.f").count()) === 1);
await M.locator("#album-mg .nxp").click(); await M.waitForTimeout(150);
check("2d：一天一页写菜名", /红烧肉/.test(await M.locator("#album-mg .pg").nth(2).innerText()));
await M.locator("#album-mg .pv").click(); await M.waitForTimeout(150);
check("2d：点左边翻回上一页", (await M.locator("#album-pn").innerText()) === "2");
await M.screenshot({ path: `${SHOTS}/22-album.png` });
await M.click("#nav-album"); await M.click("#nav-today"); await M.click("#nav-album"); await M.waitForTimeout(100);
check("2d：再进回望从封面开始", (await M.locator("#album-pn").innerText()) === "1");
// 底栏浮在内容上（小管家 #140256）：每页滚到底，最后一块的底边在底栏上面
const navTop = async () => (await M.locator(".bottom-nav .nv-pill").boundingBox()).y;
const lastAbove = async (sel) => {
  await M.evaluate(() => { const v = [...document.querySelectorAll(".view")].find((x) => !x.hidden); const s = v && v.querySelector(".screen-scroll"); if (s) s.scrollTop = s.scrollHeight; });
  await M.waitForTimeout(150);
  const bb = await M.locator(sel).last().boundingBox(); return !!bb && bb.y + bb.height <= (await navTop()) + 1;
};
check("2d：底栏是浮着的", await M.evaluate(() => getComputedStyle(document.querySelector(".bottom-nav")).position === "absolute"));
check("2d：回望页码能滚到底栏上面", await lastAbove("#album-pn"));
await M.click("#nav-today"); await M.waitForTimeout(150);
check("2d：首页最后的「近况」不被底栏挡", await lastAbove("#home-root .hm-feed"));
await M.click("#nav-buy"); await M.waitForTimeout(150);
check("2d：买菜页最后一块不被底栏挡", await lastAbove("#view-buy .screen-scroll > *:not([hidden])"));
// Codex #140257：375×667 小屏，封面右边那句不被照片压住（字底下是纯纸色，在照片上面）
const vp0 = M.viewportSize();
await M.setViewportSize({ width: 375, height: 667 }); await M.click("#nav-album"); await M.waitForTimeout(250);
const cvOk = await M.evaluate(() => { const t = document.querySelector("#album-mg .cv .vt1"), p = document.querySelector("#album-mg .cv .cv-pl"); if (!p) return true; const a = t.getBoundingClientRect(), b = p.getBoundingClientRect(); const overlap = !(a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left); const cs = getComputedStyle(t); return !overlap || (+cs.zIndex > +getComputedStyle(p).zIndex && cs.backgroundColor !== "rgba(0, 0, 0, 0)"); });
check("2d：小屏封面右边那句字不被照片压住", cvOk);
await M.screenshot({ path: `${SHOTS}/23-album-small.png` });
await M.setViewportSize(vp0); await M.click("#nav-today"); await M.waitForTimeout(100);
// 验收样图（#140814）：无密钥 + ?sample=plates，长盘、带柄锅整张显示、只淡外缘；回望食单缩略图也不裁圆
const sp = await (await browser.newContext({ ...devices["iPhone 13"], viewport: { width: 375, height: 667 } })).newPage();
await sp.goto(`${BASE}/?me=mom&sample=plates`); await sp.waitForTimeout(500);
await sp.evaluate(() => { const f = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }; MPStore.put("dinner:" + f(0), { dishes: ["清蒸鲈鱼", "红烧肉"] }); MPStore.put("dinner:" + f(1), { dishes: ["清蒸鲈鱼", "红烧肉"] }); MPStore.put("dinner:" + f(-1), { dishes: ["番茄炒蛋"] }); }); // 晚上 7 点后首页先看明天，两天都放
await sp.click("#nav-today"); await sp.waitForTimeout(300);
const spOk = await sp.evaluate(() => [...document.querySelectorAll("#home-root .hm-plate img.hm-pl")].map((i) => { const s = getComputedStyle(i); return /samples\//.test(i.src) && s.objectFit === "contain" && s.borderRadius === "0px" && /closest-side/.test(s.maskImage || s.webkitMaskImage); }));
check("样图：首页长盘、带柄锅整张显示（contain、不裁圆、closest-side 淡外缘）", spOk.length === 2 && spOk.every(Boolean), JSON.stringify(spOk));
await sp.screenshot({ path: `${SHOTS}/26-sample-home.png` });
// 短屏（375×667 + 两行没连上提示）：多盘主图缩小，第一道菜名在底栏上面（Codex #140808 ①）
check("短屏：多盘首页第一道菜名在首屏、不被底栏挡", await sp.evaluate(() => { const li = document.querySelector("#home-root .hm-mn li"), nav = document.querySelector(".bottom-nav .nv-pill"); return !!li && li.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top; }));
check("短屏：竖排标题不被盘子压住（标题在盘子上面一层）", await sp.evaluate(() => { const v = document.querySelector("#home-root .hm-tb .hm-vt"); return +getComputedStyle(v).zIndex >= 5; }));
// Codex #141118：回望封面、单菜页的样图整张在页框里（不被页边截）
const inFrame = (sel) => sp.evaluate((s) => { const i = document.querySelector(s), pg = i && i.closest(".pg"); if (!i || !pg) return false; const a = i.getBoundingClientRect(), b = pg.getBoundingClientRect(); return a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1; }, sel);
await sp.click("#nav-album"); await sp.waitForTimeout(300);
check("样图：回望封面照片整张在页框里", await inFrame("#album-mg .cv img.al-pl"));
check("样图：回望单菜页照片整张在页框里", await inFrame("#album-mg .dy img.al-pl"));
await sp.locator("#album-mg .nxp").click(); await sp.waitForTimeout(950);
check("样图：回望「一周食单」缩略图不裁圆、整张显示", await sp.evaluate(() => { const i = document.querySelector("#album-mg .wk7 img.al-sm"); if (!i) return false; const s = getComputedStyle(i); return s.objectFit === "contain" && s.borderRadius === "0px"; }));
await sp.screenshot({ path: `${SHOTS}/27-sample-album.png` });
await sp.context().close();
// 小管家 #140272 ③：没家庭密钥（顶上提示占两行）+ 375×667，回望页码也能滚到底栏上方
const nk = await (await browser.newContext({ ...devices["iPhone 13"], viewport: { width: 375, height: 667 } })).newPage();
await nk.goto(`${BASE}/?me=mom`); await nk.waitForTimeout(500);
await nk.click("#nav-album"); await nk.waitForTimeout(200);
const nkBar = await nk.locator("#sync-bar").boundingBox();
await nk.evaluate(() => { const s = document.querySelector("#view-album .screen-scroll"); s.scrollTop = s.scrollHeight; }); await nk.waitForTimeout(150);
const nkPn = await nk.locator("#album-pn").boundingBox(), nkNav = await nk.locator(".bottom-nav .nv-pill").boundingBox();
check("没密钥、提示两行、小屏：回望页码能滚到底栏上方", !!nkBar && nkBar.height > 30 && nkPn.y + nkPn.height <= nkNav.y + 1, "提示高 " + Math.round(nkBar?.height || 0));
await nk.context().close();

// 6. 买菜：「自己加的」默认折起；Weee 按钮 44px、16.5px、橙色
await M.click("#nav-buy");
check("「自己加的」默认折起", !(await M.locator("#custom-body").isVisible()) && (await M.locator("#custom-toggle").getAttribute("aria-expanded")) === "false");
const tog = await M.locator("#custom-toggle").evaluate((e) => { const s = getComputedStyle(e); return { h: e.getBoundingClientRect().height, f: s.fontSize }; });
check("展开按钮 46px 高、16px 字", Math.round(tog.h) === 46 && tog.f === "16px", JSON.stringify(tog));
const foldLooks = await M.evaluate(() => [...document.querySelectorAll("button.fold-btn, #custom-toggle, #buy-toggle")].filter((b) => b.offsetParent).map((b) => getComputedStyle(b).fontSize + "|" + getComputedStyle(b).borderRadius));
check("所有折叠是同一个样子", foldLooks.length >= 2 && new Set(foldLooks).size === 1, foldLooks.join(" "));
await M.click("#custom-toggle");
check("点开才出现常买和输入框", await M.locator("#staple-row").isVisible() && await M.locator("#custom-name").isVisible());
const weee = M.locator("#buy-list .weee-link").first();
const ws = await weee.evaluate((e) => { const s = getComputedStyle(e); return { h: e.getBoundingClientRect().height, f: s.fontSize, w: s.fontWeight, bg: s.backgroundImage, href: e.href }; });
// 返工①：全 app 统一成首页样子，Weee 不再是橙色大按钮，改墨绿字；还是 44px 高好点
check("Weee 按钮 44px 高、墨绿字、不是橙底（返工①）", Math.round(ws.h) >= 44 && !/240, 115, 42/.test(ws.bg) && /77, 95, 44/.test(await weee.evaluate((e) => getComputedStyle(e).color)), JSON.stringify({ h: ws.h, f: ws.f, w: ws.w }));
check("Weee 按钮去搜对应食材", /sayweee\.com\/zh\/search\?keyword=/.test(ws.href), ws.href);
const buyText = await M.locator("#buy-list").innerText();
check("买菜按定好的菜自动合并（有五花肉、鲈鱼）", /五花肉/.test(buyText) && /鲈鱼/.test(buyText));
await M.locator("#buy-list .buy-row", { hasText: "五花肉" }).locator(".b-name").click();
await M.waitForTimeout(150);
check("点名字不会误勾成买好了", !/买好了/.test(await M.locator("#buy-list .buy-row", { hasText: "五花肉" }).innerText()));
await M.locator("#buy-list .buy-row", { hasText: "五花肉" }).locator(".b-state").click();
await M.waitForTimeout(150);
check("买到了点一下划掉", /买好了/.test(await M.locator("#buy-list .buy-row", { hasText: "五花肉" }).innerText()));
await M.locator(".staple-chip", { hasText: "牛奶" }).locator("span").first().click();
await syncBoth(M, C);
await C.click("#nav-buy");
const egg = M.locator("#buy-list .buy-row", { hasText: "鸡蛋" }).first();
const before = +(await M.locator("#buy-badge").innerText() || 0);
await egg.locator(".nn-btn").click(); await M.waitForTimeout(150);
check("每样料都有「不用买」，点了就变灰、不算进没买的", /不用买/.test(await M.locator("#buy-list .buy-row.skipped").first().innerText()) && +(await M.locator("#buy-badge").innerText() || 0) === before - 1);
await M.click("#buy-toggle"); await M.waitForTimeout(100);
check("「做菜要买的」能折起来，折起时写着几样没买", !(await M.locator("#buy-list").isVisible()) && /样/.test(await M.locator("#buy-toggle").innerText()));
await M.click("#buy-toggle"); await M.waitForTimeout(100);
check("同步：小陈的买菜页也看到牛奶、五花肉已买", /牛奶/.test(await C.locator("#custom-list").innerText()) && /买好了/.test(await C.locator("#buy-list .buy-row", { hasText: "五花肉" }).innerText()));
await M.screenshot({ path: `${SHOTS}/05-buy.png`, fullPage: false });
await M.locator("#buy-list .weee-link").first().scrollIntoViewIfNeeded();
await M.screenshot({ path: `${SHOTS}/06-buy-weee.png` });

// 8. 底部只有一个「家里动态」（每屏一处，在最下面）
await toWeek(M);
check("妈妈屏只有一个「家里动态」", (await M.locator("#view-today .activity-lite").count()) === 1);
const order = await M.evaluate(() => { const secs = [...document.querySelectorAll("#view-today .sec")]; return secs.findIndex((s) => s.classList.contains("activity-lite")) >= secs.length - 2; });
check("「家里动态」在页面最下面", order);
const feedLink = M.locator("#view-today .history-box .dish-link-txt").first();
check("家里动态里的菜名能点", (await feedLink.count()) > 0);
if (await feedLink.count()) {
  const dn = await feedLink.textContent();
  await feedLink.scrollIntoViewIfNeeded(); await feedLink.click();
  await M.waitForTimeout(300);
  check("点动态里的菜名打开做法", (await M.locator(".sheet").innerText()).includes(dn), dn);
  await M.keyboard.press("Escape"); await M.evaluate(() => document.querySelector(".sheet-close")?.click());
  await M.waitForTimeout(300);
}
await M.locator("#view-today .activity-lite").screenshot({ path: `${SHOTS}/feed.png` });
check("家里动态里提到的人用颜色标出来，句子中间不插头像", (await M.locator("#view-today .history-box .who-ref").count()) > 0 && (await M.locator("#view-today .history-box .act-main img, #view-today .history-box .act-main .mini-av").count()) === 0);

// 语音助手（妈妈）：AI 没开通时用本地规则听懂 → 确认页 → 写入
await M.click("#voice-fab", { force: true }); // 按钮有呼吸动画
const wd = await M.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 2); return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()]; });
await M.fill(".sheet .assist-input", wd + "做鱼，后天还要蒸水蛋");
await M.locator(".sheet .sheet-cta").click();
await M.waitForSelector(".sheet .vp-item");
check("说话后先弹确认页", /对吗/.test(await M.locator(".sheet h3").innerText()));
check("「做鱼」直接对上妈妈菜谱里的「鱼」", /鱼/.test(await M.locator(".sheet .vp-item").first().innerText()));
await M.screenshot({ path: `${SHOTS}/07-voice-confirm.png` });
await M.locator(".sheet .sheet-cta").click();
await M.locator("#day-strip .day-chip").nth(2).click();
const d2 = await M.locator("#dinner-plan").innerText();
check("确认后排进那天的晚饭", /鱼/.test(d2) && /蒸水蛋/.test(d2), d2.replace(/\n/g, " "));

// 语音助手（家里人）：本地规则听懂好几件事
await C.click("#voice-fab", { force: true });
await C.fill(".sheet .assist-input", "我明天不在家吃饭，超想吃红烧带鱼，还要买酱油");
await C.locator(".sheet .sheet-cta").click();
await C.waitForSelector(".sheet .vp-item");
const acts = await C.locator(".sheet .vp-item").allInnerTexts();
check("家里人说一句话听懂 3 件事（不在家 / 想吃 / 买菜）", acts.length === 3 && /明天不在家/.test(acts[0]) && /红烧带鱼/.test(acts[1]) && /酱油/.test(acts[2]), acts.join(" | "));
await C.screenshot({ path: `${SHOTS}/10-assistant.png` });
await C.locator(".sheet .sheet-cta").click();
await C.waitForTimeout(200);
check("确认后都办好了", /明天不在家/.test(await C.locator("#sum-home-val").innerText()) && /红烧带鱼/.test(await C.locator("#fam-wishes").innerText()));
// 语音助手走 AI（假 Qwen）
await C.click("#voice-fab", { force: true });
await C.fill(".sheet .assist-input", "AI测试 那天不回来吃，想吃卤牛肉");
await C.locator(".sheet .sheet-cta").click();
await C.waitForSelector(".sheet .vp-item");
check("AI 听懂的结果也先给人确认", (await C.locator(".sheet .vp-item").count()) === 2 && /卤牛肉/.test(await C.locator(".sheet").innerText()));
await C.locator(".sheet .sheet-close").last().click();
// 语音助手：点「说话」→ 手机录音 → 转成 16k WAV 交给 Qwen 听写 → 自动接着听懂
await C.click("#voice-fab", { force: true });
await C.locator(".sheet .vp-mic").click();
await C.waitForSelector("#rec-bar:not([hidden])");
check("点说话后出现「正在听」红条", /正在听/.test(await C.locator("#rec-bar").innerText()));
await C.waitForTimeout(1500);
await C.locator("#rec-bar").click();
await C.waitForSelector(".sheet .vp-item", { timeout: 15000 });
await C.locator(".sheet .sheet-close").last().click();
// 说完停一下就自动结束：换成「先说 1.2 秒、然后安静」的假声音
await C.evaluate(() => {
  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext(), osc = ctx.createOscillator(), g = ctx.createGain(), dst = ctx.createMediaStreamDestination();
    g.gain.value = 0; osc.frequency.value = 220; osc.connect(g); g.connect(dst); osc.start();
    setTimeout(() => { g.gain.value = 0.6; }, 600); setTimeout(() => { g.gain.value = 0; }, 1800);
    return dst.stream;
  };
});
await C.click("#voice-fab", { force: true });
await C.locator(".sheet .vp-mic").click();
await C.waitForSelector("#rec-bar:not([hidden])");
const autoT0 = Date.now();
await C.waitForSelector(".sheet .vp-item", { timeout: 9000 }).catch(() => {});
check("说完停一下，不用点就自动结束", (await C.locator(".sheet .vp-item").count()) > 0, (Date.now() - autoT0) + "ms");
check("录音转成 16k 单声道 WAV 发给 Qwen", lastAudio && lastAudio.riff === "RIFF" && lastAudio.wave === "WAVE" && lastAudio.rate === 16000 && lastAudio.bytes > 20000, JSON.stringify(lastAudio));
check("听写回来的字自动接着听懂：周五不在家", /(周五|明天|今天|后天)不在家吃饭/.test(await C.locator(".sheet .vp-item").first().innerText()), await C.locator(".sheet").innerText().then((t) => t.slice(0, 80).replace(/\n/g, " ")));
await C.locator(".sheet .sheet-close").last().click();
// 加新菜：AI 写配料和做法
await C.click("#nav-menu");
await C.click("#menu-plus"); await C.click("#menu-add-btn");
await C.fill(".sheet input.add-input", "酸汤肥牛");
await C.locator(".sheet .ai-btn").click();
await C.waitForTimeout(300);
check("加新菜：AI 写好配料和做法", /肥牛卷 400克/.test(await C.locator(".sheet textarea").first().inputValue()) && /酸汤/.test(await C.locator(".sheet textarea").nth(1).inputValue()));
await C.locator(".sheet .sheet-close").last().click();

// 在「加新菜」那页说了一整句话：要听懂是「明天晚饭做红烧肉」，不能把整句话当成菜名
const tmrIso = await M.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 1); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); });
await M.click("#nav-menu");
await M.click("#menu-plus"); await M.click("#menu-add-btn");
await M.fill(".sheet input.add-input", "明天晚上还是吃红烧肉");
await M.locator(".sheet .sheet-cta").click();
await M.waitForSelector(".sheet .vp-item");
const sentTxt = await M.locator(".sheet .vp-item").first().innerText();
check("菜名那格里写了一句话：听懂成「明天晚饭做红烧肉」", /明天晚饭做「红烧肉」/.test(sentTxt) && /菜谱里有的/.test(sentTxt) && (await M.locator(".sheet .vp-item img").count()) === 1, sentTxt.replace(/\n/g, " "));
await M.locator(".sheet .sheet-cta").click(); await M.waitForTimeout(300);
check("排进了明天晚饭，没有建出一道叫整句话的菜", (await M.evaluate((d) => MPStore.get("dinner:" + d).dishes.includes("红烧肉"), tmrIso)) && ![...db.keys()].some((k) => k.startsWith("dish:") && /明天|还是/.test(k)));
check("办完以后上面出现「撤销」", await M.locator("#undo-bar").isVisible() && /撤销/.test(await M.locator("#undo-bar .ub-btn").innerText()));
// 撤销：说错了（后天晚饭做东坡肉，一道新菜）→ 点撤销 → 晚饭改回去，新菜也没了，动态里那条也拿掉
const d2Iso = await M.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 2); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); });
const before2 = await M.evaluate((d) => JSON.stringify((MPStore.get("dinner:" + d) || {}).dishes || []), d2Iso);
await M.click("#menu-plus"); await M.click("#menu-add-btn");
await M.fill(".sheet input.add-input", "后天晚饭做东坡肉");
await M.locator(".sheet .sheet-cta").click();
await M.waitForSelector(".sheet .vp-item");
check("新菜在确认页标着「新菜，会加进菜谱」", /新菜，会加进菜谱/.test(await M.locator(".sheet .vp-item").first().innerText()));
await M.locator(".sheet .sheet-cta").click(); await M.waitForTimeout(300);
const mid2 = await M.evaluate((d) => [MPStore.get("dinner:" + d).dishes.includes("东坡肉"), !!MPStore.get("dish:东坡肉")], d2Iso);
await M.locator("#undo-bar .ub-btn").click(); await M.waitForTimeout(300);
const after2 = await M.evaluate((d) => [JSON.stringify((MPStore.get("dinner:" + d) || {}).dishes || []), !!MPStore.get("dish:东坡肉"), MPStore.list("log:").some((l) => /东坡肉/.test(l.data.text || ""))], d2Iso);
check("点「撤销」：晚饭改回原样，新菜和动态也拿掉", mid2[0] && mid2[1] && after2[0] === before2 && !after2[1] && !after2[2] && !(await M.locator("#undo-bar").isVisible()), JSON.stringify([mid2, after2]));
// 没说哪天：「还是吃清蒸鲈鱼」也认得出是菜谱里的菜
await M.click("#menu-plus"); await M.click("#menu-add-btn");
await M.fill(".sheet input.add-input", "还是吃清蒸鲈鱼吧");
await M.locator(".sheet .sheet-cta").click();
await M.waitForSelector(".sheet .vp-item");
check("「还是吃清蒸鲈鱼吧」认出是菜谱里的清蒸鲈鱼", /晚饭做「清蒸鲈鱼」/.test(await M.locator(".sheet .vp-item").first().innerText()));
await M.locator(".sheet .sheet-close").last().click();
// 只写一个真的新菜名：照原来的走，不打扰
await M.click("#menu-plus"); await M.click("#menu-add-btn");
await M.fill(".sheet input.add-input", "佛跳墙");
await M.locator(".sheet .sheet-cta").click(); await M.waitForTimeout(200);
check("只写一个新菜名，还是照原来的加新菜", /加进晚饭菜谱/.test(await M.locator(".sheet").innerText()) && /佛跳墙/.test(await M.locator(".sheet").innerText()));
await M.locator(".sheet .sheet-close").last().click();
// 输入框旁边的小话筒：说一整句也听得懂（假听写回来的是「我周五不在家吃饭。」）
await C.evaluate(() => { delete navigator.mediaDevices.getUserMedia; });
await C.click("#nav-menu");
await C.click("#menu-plus"); await C.click("#menu-add-btn");
await C.locator(".sheet .name-row .voice-btn").click();
await C.waitForSelector("#rec-bar:not([hidden])");
await C.waitForTimeout(1200);
await C.locator("#rec-bar").click();
await C.waitForSelector(".sheet .vp-item", { timeout: 15000 });
check("加新菜页的小话筒说整句话：听懂成「周五不在家」，不是菜名", /(周五|明天|今天|后天)不在家吃饭/.test(await C.locator(".sheet .vp-item").first().innerText()));
await C.locator(".sheet .sheet-close").last().click();
// 买菜那格也一样
await M.click("#nav-buy");
if (!(await M.locator("#custom-name").isVisible())) await M.click("#custom-toggle");
await M.fill("#custom-name", "后天晚饭做番茄炒蛋");
await M.click("#custom-add-btn");
await M.waitForSelector(".sheet .vp-item");
check("买菜那格写了一句话也听懂", /后天晚饭做「番茄炒蛋」/.test(await M.locator(".sheet .vp-item").first().innerText()) && !/后天晚饭/.test(await M.locator("#custom-list").innerText()));
await M.locator(".sheet .sheet-close").last().click();
await toWeek(M);

// 9. 全中文；没有中英文混写（菜名、人名 Vicky 和品牌名 Weee 除外）
const visible = await M.locator("body").innerText();
const eng = (visible.match(/[A-Za-z]{2,}/g) || []).filter((w) => !["Vicky", "Weee"].includes(w));
check("界面没有英文混写", eng.length === 0, eng.join(","));

// 通知：首页有提示条；「我的」里能打开
await toWeek(M); await M.waitForTimeout(150);
check("首页有「打开通知」提示条（说清楚通知什么）", await M.locator("#view-today .notify-banner").isVisible() && /有人点|家里人点/.test(await M.locator("#view-today .notify-banner").innerText()));
// 想吃新的早饭：家里还没有的 → 进「大家最近想吃」→ 妈妈标「家里有了」→ 进菜谱 → 妈妈标「吃完了」
await toWeek(C); await C.click("#dtab-order"); await C.waitForTimeout(150);
if (!(await C.locator("#fam-breakfast").isVisible())) await C.click("#fam-bf-toggle");
await C.locator("#fam-breakfast .d-row").nth(3).locator("button").click();
check("点早饭最下面是「想吃新的早饭」，不再直接写进那天", await C.locator(".sheet .bf-new-btn").isVisible() && !/写下来/.test(await C.locator(".sheet").innerText()));
await C.locator(".sheet .bf-new-btn").click();
await C.fill("#bf-wish-input", "生煎包");
await C.locator(".sheet .sheet-cta").click(); await C.waitForTimeout(200);
await syncBoth(C, M);
check("新早饭不定进哪天，也还不在早饭菜谱里", !/生煎包/.test(await C.locator("#fam-breakfast").innerText()) && db.get("dish:生煎包").data.stock === "wish");
await toWeek(M); await M.click("#tab-plan"); await M.waitForTimeout(150);
const bfChip = M.locator("#wishes .chip", { hasText: "生煎包" });
check("妈妈在「大家最近想吃」里看到生煎包，带早饭标记", (await bfChip.locator(".bf-wish-tag").innerText()).trim() === "早饭");
await bfChip.click();
check("点开有「加到买菜清单」和「家里有了」", /加到买菜清单/.test(await M.locator(".sheet").innerText()) && /家里有了/.test(await M.locator(".sheet").innerText()));
await M.locator(".sheet .sheet-cta").click(); await M.waitForTimeout(200);
await syncBoth(M, C);
const haveLog = [...db.values()].find((x) => x.id.startsWith("log:") && /生煎包家里有了/.test(x.data.text || ""));
check("家里有了：从想吃里拿掉，只通知想吃的人（小陈）", !/生煎包/.test(await M.locator("#wishes").innerText()) && haveLog && haveLog.data.to.join() === "chen" && !db.get("dish:生煎包").data.stock, haveLog && JSON.stringify(haveLog.data.to));
await C.locator("#fam-breakfast .d-row").nth(3).locator("button").click();
await C.locator(".sheet .pick-card", { hasText: "生煎包" }).click();
await C.locator(".sheet .sheet-cta").first().click(); await C.waitForTimeout(150);
check("家里有了以后，想吃的人自己选哪天吃", /生煎包/.test(await C.locator("#fam-breakfast .d-row").nth(3).innerText()));
await syncBoth(C, M);
await M.click("#nav-menu"); await M.locator("#menu-tabs button", { hasText: "早饭" }).click();
await M.locator(".menu-row", { hasText: "生煎包" }).locator(".stock-btn").click(); await M.waitForTimeout(200);
await syncBoth(M, C);
const outLog = [...db.values()].find((x) => x.id.startsWith("log:") && /生煎包吃完了/.test(x.data.text || ""));
check("妈妈点「吃完了」：变灰，提醒点了的人换一样", /吃完了/.test(await M.locator(".menu-row", { hasText: "生煎包" }).innerText()) && outLog && outLog.data.to.join() === "chen" && /换一样/.test(await C.locator("#fam-breakfast .d-row").nth(3).innerText()));
await C.locator("#fam-breakfast .d-row").nth(0).locator("button").click();
check("吃完了的早饭家里人点不了", (await C.locator(".sheet .pick-card.out", { hasText: "生煎包" }).count()) === 1);
await C.locator(".sheet .sheet-close").last().click();
await C.click("#nav-menu"); await C.locator("#menu-tabs button", { hasText: "早饭" }).click();
check("「吃完了」按钮只有妈妈有", (await C.locator(".stock-btn").count()) === 0);
await M.locator(".menu-row", { hasText: "生煎包" }).locator(".stock-btn").click(); await M.waitForTimeout(150);
check("妈妈点「又有了」就恢复", !/吃完了，等再买/.test(await M.locator(".menu-row", { hasText: "生煎包" }).innerText()));
await M.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await C.locator("#menu-tabs button", { hasText: "晚饭" }).click();
await toWeek(M); await toWeek(C);
// 我的：换人、反馈（2d 起从首页右上角头像进）
await M.click("#nav-today"); await M.locator("#home-root .hm-me").click(); await M.waitForTimeout(100);
await M.locator("#notify-sec .sheet-cta").click();
await M.waitForTimeout(600);
check("打开通知：手机订阅交给后台（记着是妈妈）", pushSubs.some((p) => p.who === "mom" && p.enable === true && /push.example/.test(p.sub.endpoint)), JSON.stringify(pushSubs).slice(0, 160));
check("打开后马上发一条试试，「我的」里显示已打开", notifyCalls.some((c) => c.task === "test" && c.who === "mom") && /已经打开/.test(await M.locator("#notify-sec").innerText()));
check("打开后首页提示条不见了", !(await M.locator("#view-today .notify-banner").isVisible()));
await M.screenshot({ path: `${SHOTS}/08-profile.png` });
check("「我的」页有图片来源", /图片来源/.test(await M.locator("#credits-sec").innerText()));
check("2c：「我的」页没有「我的小结」", !/我的小结/.test(await M.locator("#view-profile").innerText()));
check("「我的」页有发给家里人的链接", (await M.locator("#share-sec .share-row").count()) === 4);
await M.locator("#view-profile [data-fb-slot] input").fill("字再大一点");
await M.locator("#view-profile [data-fb-slot] .sheet-cta").click();
await syncBoth(M, C);
check("反馈直接送到后台（带名字）", feedback.some((f) => f.who === "mom" && f.msg === "字再大一点"));
check("反馈不留在 App 里给家里人看", (await M.locator(".fb-list, .fb-item").count()) === 0 && ![...db.keys()].some((k) => k.startsWith("fb:")));

// 刷新后数据还在（不是 demo，不会恢复原样）
await M.reload(); await M.waitForTimeout(500);
check("刷新后客人「姑姑一家」还是只有一条", await M.evaluate(() => MPStore.list("guest:").filter((x) => x.data.label === "姑姑一家" && !x.data.deleted).length) === 1);
await toWeek(M); await M.click("#tab-plan"); await M.waitForTimeout(100);
await M.locator("#day-strip .day-chip").nth(0).click();
check("刷新后计划还在", /红烧肉/.test(await M.locator("#dinner-plan").innerText()));

// 图标
check("主屏图标是原创的（不引用外站图）", !(await M.content()).includes("homeflavors") && !(await M.content()).includes("halfphoto"));

// 第一次打开（没有 me）：问这部手机是谁的
const fresh = await browser.newContext({ ...devices["iPhone 13"] });
await fresh.route("**/rest/v1/rpc/**", fakeSupabase);
const F = await fresh.newPage();
await F.goto(`${BASE}/?h=${H}`);
check("第一次打开问「这部手机是谁的」", await F.locator("#welcome").isVisible());
await F.screenshot({ path: `${SHOTS}/00-welcome.png` });
// 没有家庭密钥：本机模式提示
const local = await browser.newContext({ ...devices["iPhone 13"] });
const L = await local.newPage();
await L.goto(`${BASE}/?me=vicky`);
check("没有链接密钥时提示还没连上同步", /还没连上全家同步/.test(await L.locator("#sync-bar").innerText()));

// 想吃的排最上 + 感谢的话
await C.click("#nav-menu");
await C.locator("#menu-tabs button", { hasText: "晚饭" }).click();
await C.locator(".menu-row", { hasText: "小酥肉" }).locator(".want-btn").click();
check("点菜时有感谢的话可以选", (await C.locator(".sheet .thanks-chip").count()) === 3);
await C.locator(".sheet .thanks-chip", { hasText: "妈妈辛苦啦" }).click();
await C.locator(".sheet .crave-btn.lv2").click();
await C.waitForTimeout(200);
const wantedRows = await C.locator("#menu-list .menu-row.wanted .mn-name").allInnerTexts();
const firstRows = await C.locator("#menu-list .menu-row .mn-name").allInnerTexts();
check("想吃的菜排在菜谱最上面（越想吃越靠上）", wantedRows.some((t) => /小酥肉/.test(t)) && firstRows.slice(0, wantedRows.length).join("|") === wantedRows.join("|") && /超想吃|❤️/.test(wantedRows[0]), wantedRows.join(" | ").replace(/\n/g, " "));
check("想吃带着那句感谢的话", /妈妈辛苦啦/.test(await C.locator("#fam-wishes").innerText()));
// 加新菜：排在上面，加完问想不想吃
await C.click("#menu-plus"); await C.click("#menu-add-btn");
await C.fill(".sheet input.add-input", "酸菜鱼");
await C.locator(".sheet .sheet-cta").click();
await C.locator(".sheet .sheet-cta").click();
check("加完新菜问「你想吃吗」", /你想吃吗/.test(await C.locator(".sheet h3").innerText()));
await C.locator(".sheet .sheet-close").first().click();
await C.waitForTimeout(200);
const rowsNow = await C.locator("#menu-list .menu-row .mn-name").allInnerTexts();
const nWanted = await C.locator("#menu-list .menu-row.wanted").count();
check("新加的菜排在上面（想吃的之后）", /酸菜鱼/.test(rowsNow[nWanted]), rowsNow.slice(0, nWanted + 1).join(" | ").replace(/\n/g, " "));
await C.screenshot({ path: `${SHOTS}/09-menu-family.png` });

check("没照片的菜自动请 AI 画，有自带照片的不画", aiCalls.photo.length > 0 && !aiCalls.photo.includes("红烧肉") && aiCalls.photo.includes("小酥肉"), aiCalls.photo.slice(0, 6).join("、"));
check("同一道菜不重复请 AI 画", new Set(aiCalls.photo).size === aiCalls.photo.length, aiCalls.photo.length + " 次");
// 有自带照片的菜也能点「AI 画一张」；画失败了原来的照片留着
await C.locator("#menu-list .menu-row", { hasText: "红烧肉" }).first().click();
await C.waitForTimeout(150);
await C.locator(".sheet .rec-more").click(); await C.waitForTimeout(100); // 改菜、换图收在「更多」里
check("做法页有「AI 画一张」（有照片的菜也有）", /AI 画一张/.test(await C.locator(".sheet .rec-acts").innerText()));
await C.locator(".sheet .mini-btn", { hasText: "AI 画一张" }).click();
await C.waitForTimeout(600);
check("点了马上请 AI 画（带 manual），失败了说原来的照片留着", aiCalls.manualPhoto.includes("红烧肉") && /原来的照片先留着/.test(await C.locator("#toast").innerText()), await C.locator("#toast").innerText());
await C.screenshot({ path: `${SHOTS}/09b-recipe-ai-photo.png` });
await C.evaluate(() => { document.querySelector("#sheet-wrap")?.classList.remove("open"); });
// 晚上 7 点以后：照着做、本周菜单都从明天开始
const night = await phone("mom", NIGHT_TZ);
check("晚上 7 点后打开首页，先看明天", /明/.test(await night.page.locator("#home-root .hm-days button.on").innerText()), await night.page.locator("#home-root .hm-days button.on").innerText());
await toWeek(night.page);
await night.page.click("#tab-cook");
await night.page.waitForTimeout(200);
const firstChip = await night.page.locator("#cook-strip .day-chip").first().innerText();
check("晚上 7 点后，照着做从明天开始（今天挪走）", /明天/.test(firstChip) && /明天/.test(await night.page.locator("#cook-strip .day-chip.on").innerText()) && /明天/.test(await night.page.locator("#cook-when").innerText()), NIGHT_TZ + " " + firstChip.replace(/\n/g, " "));
// 晚上 7 点后：今天没点「做好了」的菜，问做了吗；还没做可以选改到哪天
const NP = night.page;
await NP.click("#tab-plan");
await NP.evaluate(() => { const d = new Date(); const iso = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); window.__today = iso; MPStore.put("dinner:" + iso, { dishes: ["土豆丝", "地三鲜"] }); });
await NP.waitForTimeout(300);
check("晚上 7 点后问「今天的菜做了吗」", await NP.locator("#tonight-check").isVisible() && (await NP.locator("#tonight-check .tc-row").count()) === 2);
await NP.locator("#tonight-check .tc-row", { hasText: "土豆丝" }).locator(".tc-no").click();
check("点「还没做，改天」弹出来选哪天（6 天）", (await NP.locator(".sheet .g-day-btn").count()) === 6 && /改到哪天/.test(await NP.locator(".sheet").innerText()));
await NP.locator(".sheet .g-day-btn").nth(2).click(); await NP.waitForTimeout(250);
const moved = await NP.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 3); const iso = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); return [MPStore.get("dinner:" + window.__today).dishes.join(), MPStore.get("dinner:" + iso).dishes.join()]; });
check("选了哪天就改到哪天", moved[0] === "地三鲜" && /土豆丝/.test(moved[1]), moved.join(" | "));
await NP.locator("#tonight-check .tc-yes").click(); await NP.waitForTimeout(250);
check("点「做了」就不再问", !(await NP.locator("#tonight-check").isVisible()));
await night.ctx.close();
const nightFam = await phone("chen", NIGHT_TZ);
await toWeek(nightFam.page);
await nightFam.page.click("#dtab-menu"); await nightFam.page.waitForTimeout(150);
check("晚上 7 点后，本周菜单也从明天开始", /明天/.test(await nightFam.page.locator("#fam-day-strip .day-chip.on").innerText()));
await nightFam.ctx.close();
const noonFam = await phone("chen", NOON_TZ);
await toWeek(noonFam.page);
await noonFam.page.waitForSelector("#view-family:not([hidden])");
await noonFam.page.click("#fam-bf-toggle");
const firstBf = await noonFam.page.locator("#fam-breakfast .d-row").first().innerText();
check("过了中午 12 点，我的早饭从明天开始", /明天/.test(firstBf) && !/今天/.test(firstBf), NOON_TZ + " " + firstBf.replace(/\n/g, " "));
check("首页一行一件事：在家吃饭 / 早饭 / 晚饭想吃", /晚饭想吃/.test(await noonFam.page.locator("#family-main").innerText()));
check("首页这几件事合在一张小卡里", (await noonFam.page.locator("#view-family .sum-card .sum-item").count()) === 3);
await noonFam.ctx.close();
const amFam = await phone("chen", DAY_TZ);
await toWeek(amFam.page);
await amFam.page.waitForSelector("#view-family:not([hidden])");
await amFam.page.click("#fam-bf-toggle");
check("中午以前，我的早饭从今天开始", /今天/.test(await amFam.page.locator("#fam-breakfast .d-row").first().innerText()), DAY_TZ);
await amFam.page.screenshot({ path: `${SHOTS}/fam-cards.png`, fullPage: false });
await amFam.ctx.close();

// 第三批反馈：定晚饭能说/写菜名；帮我想新菜先选口味（川菜、粤菜…）
await toWeek(M); await M.click("#tab-plan"); await M.waitForTimeout(150);
await M.locator("#day-strip .day-chip").nth(5).click(); await M.waitForTimeout(100);
await M.locator("#dinner-plan .plan-empty, #dinner-plan .add-dish").first().click();
check("定晚饭有说菜名/写菜名的框和话筒", await M.locator(".sheet .name-row .add-input").isVisible() && await M.locator(".sheet .name-row .voice-btn").isVisible());
await M.fill(".sheet .name-row .add-input", "带鱼");
check("写「带鱼」，菜谱里的红烧带鱼跳出来", await M.locator(".sheet .found-box .pick-card", { hasText: "红烧带鱼" }).count() === 1);
await M.fill(".sheet .name-row .add-input", "红烧");
await M.screenshot({ path: `${SHOTS}/11a-mom-search.png` });
check("写「红烧」也找得到红烧带鱼", await M.locator(".sheet .found-box .pick-card", { hasText: "红烧带鱼" }).count() === 1);
await M.fill(".sheet .name-row .add-input", "黄焖鸡");
const addNewBtn = M.locator(".sheet .found-box .sheet-cta", { hasText: "加新菜「黄焖鸡」" });
check("菜谱里没有的，出「加新菜」按钮", await addNewBtn.count() === 1);
await addNewBtn.click(); await M.waitForTimeout(150);
check("新菜加进菜谱、定进这天的晚饭", /黄焖鸡/.test(await M.locator("#dinner-plan").innerText()) && await M.evaluate(() => !!MPStore.get("dish:黄焖鸡")));
await M.locator("#dinner-plan .add-dish").click();
await M.locator(".sheet .rec-inline").click();
await M.waitForSelector(".sheet .rec-styles");
check("帮我想新菜先给口味选择", (await M.locator(".sheet .style-chip").allInnerTexts()).join(" ").includes("川菜") && (await M.locator(".sheet .style-chip").allInnerTexts()).join(" ").includes("粤菜"));
await M.waitForTimeout(800);
check("一打开帮我想新菜，就在后台先准备好「家常菜」", aiCalls.suggest.some((x) => x.style === "家常菜"), aiCalls.suggest.map((x) => x.style || "随便").join(","));
await M.locator(".sheet .style-chip", { hasText: "川菜" }).click();
await M.waitForSelector(".sheet .rec-card >> text=水煮牛肉");
check("想新菜只先给菜名和主料（快）", /主料：牛肉、姜/.test(await M.locator(".sheet .rec-card", { hasText: "宫保鸡丁" }).innerText()));
await M.locator(".sheet .rec-card", { hasText: "宫保鸡丁" }).locator(".mini-btn", { hasText: "看做法" }).click();
await M.waitForSelector(".sheet >> text=牛肉切片腌 10 分钟。");
check("点「看做法」才请 AI 写做法", (aiCalls.recipe || 0) >= 1);
await M.locator(".sheet .sheet-close", { hasText: "返回" }).click();
await M.waitForSelector(".sheet .rec-card >> text=水煮牛肉");
const lastSug = aiCalls.suggest[aiCalls.suggest.length - 1];
check("选川菜就请 AI 想川菜，避开菜谱里已有的", lastSug.style === "川菜" && lastSug.avoid.includes("红烧带鱼") && lastSug.avoid.includes("黄焖鸡"), JSON.stringify({ style: lastSug.style, n: lastSug.avoid.length }));
await M.locator(".sheet .rec-card", { hasText: "水煮牛肉" }).locator(".want-btn").click(); await M.waitForTimeout(150);
check("在定晚饭里挑中的新菜直接定进这天", /水煮牛肉/.test(await M.locator("#dinner-plan").innerText()));
await M.waitForTimeout(400);
check("挑中的新菜，配料做法在后台补上", await M.evaluate(() => { const d = MPStore.get("dish:水煮牛肉"); return !!d && d.ings.includes("牛肉 300克") && d.steps.length === 3; }));
await M.screenshot({ path: `${SHOTS}/11-mom-add-dish.png` });
await toWeek(C); await C.click("#dtab-order"); await C.waitForTimeout(150);
await C.click("#fam-order-btn");
check("家里人「晚饭我想吃」里也有帮我想新菜", await C.locator(".sheet .rec-inline").isVisible());
await C.locator(".sheet .rec-inline").click();
await C.waitForSelector(".sheet .rec-styles");
await C.locator(".sheet .style-chip", { hasText: "粤菜" }).click();
await C.waitForSelector(".sheet .rec-card >> text=干炒牛河");
await C.screenshot({ path: `${SHOTS}/12-suggest.png` });
await C.locator(".sheet .rec-card", { hasText: "干炒牛河" }).locator(".want-btn").click(); await C.waitForTimeout(120);
check("家里人挑中新菜，接着选有多想吃", /干炒牛河/.test(await C.locator(".sheet h3").innerText()) && await C.locator(".sheet .crave-btn").count() > 0);
await C.locator(".sheet .crave-btn").first().click(); await C.waitForTimeout(120);

// 晚上看了「明天」，放下手机，过了 1 小时以上再拿起来：回到默认那天，不停在「明天」
await toWeek(M); await M.click("#tab-plan"); await M.waitForTimeout(100);
await M.locator("#day-strip .day-chip").nth(3).click(); await M.waitForTimeout(100);
await M.evaluate(() => {
  const setHidden = (v) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => v }); document.dispatchEvent(new Event("visibilitychange")); };
  setHidden(true);
  const real = Date.now; Date.now = () => real() + 2 * 3600 * 1000;
  setHidden(false);
  Date.now = real;
});
await M.waitForTimeout(300);
check("离开 1 小时以上再回来，日子回到今天", /今天/.test(await M.locator("#day-strip .day-big .db-rel").innerText()));
// 选菜的单子：上面有分类，按想吃/常做排
await M.locator("#dinner-plan .plan-empty, #dinner-plan .add-dish").first().click();
const fchips = await M.locator(".sheet .dish-grid-wrap .filter-chip").allInnerTexts();
check("定晚饭的菜单子上面有分类", fchips.length >= 3 && /全部/.test(fchips[0]), fchips.join(" "));
await M.locator(".sheet .dish-grid-wrap .filter-chip", { hasText: "鱼" }).click();
const fishOnly = await M.locator(".sheet .dish-grid-wrap .pick-card .pk-name").allInnerTexts();
check("点「鱼」只剩鱼", fishOnly.length > 0 && fishOnly.every((t) => /鱼/.test(t)), fishOnly.join(" ").replace(/\n/g, " ").slice(0, 80));
await M.screenshot({ path: `${SHOTS}/13-mom-picker.png` });
await M.locator(".sheet .sheet-close").last().click();
await toWeek(C); await C.click("#dtab-order"); await C.waitForTimeout(150);
await C.click("#fam-order-btn");
const firstRowBox = await C.locator(".sheet .name-row").boundingBox(), gridBox = await C.locator(".sheet .dish-grid-wrap").boundingBox();
check("家里人「晚饭想吃什么」：输入框在最上面，下面有分类", firstRowBox.y < gridBox.y && (await C.locator(".sheet .dish-grid-wrap .filter-chip").count()) >= 3);
await C.fill(".sheet .name-row .add-input", "排骨");
check("家里人写菜名，菜谱里的马上跳出来", (await C.locator(".sheet .found-box .pick-card").count()) >= 1);
await C.screenshot({ path: `${SHOTS}/14-fam-picker.png` });
await C.locator(".sheet .sheet-close").last().click();

// 新菜：家里后来加的、还没吃过的标「新」；吃过（做好了，或者定的那天过去了）就不标
await M.click("#nav-menu"); await M.waitForTimeout(150);
await M.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await M.waitForTimeout(150);
check("菜谱里：新加还没吃过的菜标「新」", await M.locator(".menu-row", { hasText: "酸菜鱼" }).locator(".new-tag").count() === 1);
check("菜谱里：原来就有的菜不标「新」", await M.locator(".menu-row", { hasText: "红烧带鱼" }).locator(".new-tag").count() === 0);
await M.evaluate(() => { const d = new Date(); d.setDate(d.getDate() - 1); const iso = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); MPStore.put("dinner:" + iso, { dishes: ["酸菜鱼"] }); });
await toWeek(M); await M.waitForTimeout(1000); await M.click("#nav-menu"); await M.waitForTimeout(150);
await M.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await M.waitForTimeout(150);
check("定在昨天吃过了，就不再标「新」", await M.locator(".menu-row", { hasText: "酸菜鱼" }).locator(".new-tag").count() === 0);
check("还没吃过的新菜（定在以后）继续标「新」", await M.locator(".menu-row", { hasText: "黄焖鸡" }).locator(".new-tag").count() === 1);
await M.locator(".menu-row", { hasText: "黄焖鸡" }).screenshot({ path: `${SHOTS}/16-new-tag.png` });

// 「下周四晚上吃火鸡」：是下个礼拜的周四，不是今天（以前今天是周四时会排进今天）
const nextWk = await M.evaluate(() => {
  const t = new Date(), a = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  const mon = new Date(a); mon.setDate(a.getDate() - ((a.getDay() + 6) % 7) + 7);
  const thu = new Date(mon); thu.setDate(mon.getDate() + 3);
  const f = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  return { thu: f(thu), diff: Math.round((thu - a) / 86400000) };
});
await M.click("#nav-menu");
await M.click("#menu-plus"); await M.click("#menu-add-btn");
await M.fill(".sheet input.add-input", "下周四晚上吃火鸡");
await M.locator(".sheet .sheet-cta").click();
await M.waitForSelector(".sheet .vp-item");
const nwTxt = await M.locator(".sheet .vp-item").first().innerText();
check("「下周四晚上吃火鸡」听懂成下周四，不是今天", nextWk.diff >= 7 ? /下周四晚饭做「火鸡」/.test(nwTxt) : /晚饭做「火鸡」/.test(nwTxt) && !/今天/.test(nwTxt), nwTxt.replace(/\n/g, " "));
await M.locator(".sheet .sheet-cta").click(); await M.waitForTimeout(300);
check("火鸡定进了下周四", await M.evaluate((d) => { const x = MPStore.get("dinner:" + d); return !!x && x.dishes.includes("火鸡"); }, nextWk.thu), nextWk.thu);
check("今天没有被排进火鸡", await M.evaluate(() => { const t = new Date(); const d = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); const x = MPStore.get("dinner:" + d); return !x || !x.dishes.includes("火鸡"); }));
await toWeek(M); await M.click("#tab-plan"); await M.waitForTimeout(200);
const stripTxt = await M.locator("#day-strip .day-grid").innerText();
check("排到下周四的晚饭，在选日子里看得到（写「下周四」）", nextWk.diff < 7 || (/下周四/.test(stripTxt) && /✓ 已定/.test(stripTxt)), stripTxt.replace(/\n/g, " ").slice(-60));
await M.locator("#day-strip").screenshot({ path: `${SHOTS}/17-next-week.png` });

// 想吃：妈妈可以点「以后再做」，挪进折起来的小区；点「拿回来」又回来。家里人没有这个按钮
await syncBoth(C, M);
await toWeek(M); await M.click("#tab-plan"); await M.waitForTimeout(200);
const lw = M.locator("#wishes .wish-row .chip", { hasText: "干炒牛河" });
check("妈妈的想吃后面有「以后再做」", await lw.locator(".later-btn").count() === 1);
await lw.locator(".later-btn").click(); await M.waitForTimeout(200);
check("点了以后不在「最近想吃」里", await M.locator("#wishes .wish-row .chip", { hasText: "干炒牛河" }).count() === 0 && /以后再做（1）/.test(await M.locator("#wishes").innerText()));
await M.locator("#wishes .fold-btn", { hasText: "以后再做" }).click(); await M.waitForTimeout(150);
check("点开「以后再做」看得到，能拿回来", await M.locator("#wishes .later-chips .chip", { hasText: "干炒牛河" }).locator(".later-btn", { hasText: "拿回来" }).count() === 1);
await M.locator("#wishes").screenshot({ path: `${SHOTS}/18-later.png` });
await syncBoth(M, C);
await toWeek(C); await C.click("#dtab-order"); await C.waitForTimeout(200);
check("小陈那边看到自己的想吃写着「以后再做」，没有按钮", /干炒牛河[\s\S]*以后再做/.test(await C.locator("#fam-wishes").innerText()) && await C.locator("#fam-wishes .later-btn").count() === 0);
await M.locator("#wishes .later-chips .later-btn", { hasText: "拿回来" }).click(); await M.waitForTimeout(200);
check("拿回来又回到「最近想吃」", await M.locator("#wishes .wish-row .chip", { hasText: "干炒牛河" }).count() === 1 && !/以后再做（/.test(await M.locator("#wishes").innerText()));
// 少点说明：家里人那屏没有小字说明；妈妈那屏留「先点哪天」
check("家里人那屏没有小字说明", await C.locator("#view-family .hint").count() === 0 && !/挑一道，再选有多想吃/.test(await C.locator("#view-family").innerText()));
check("妈妈那屏不写「先点哪天」这类说明", !/先点哪天|晚上定这一周|做饭时看/.test(await M.locator("#view-today").innerText()));
await C.click("#fam-order-btn");
check("家里人点菜那页不写说明句", await C.locator(".sheet .sheet-sub").count() === 0);
await C.locator(".sheet .sheet-close").last().click();

// 贴小红书链接加菜：菜谱页有按钮；不是菜谱的说清楚；读好了能改、加进菜谱，做法页有原帖链接
await C.click("#nav-menu"); await C.waitForTimeout(150);
await C.click("#menu-plus");
check("菜谱页「＋」里有「贴小红书链接加菜」", await C.locator("#menu-link-btn").isVisible());
await C.click("#menu-link-btn");
await C.locator(".sheet textarea").fill("看看这个 http://xhslink.com/notrecipe 复制本条信息");
await C.locator(".sheet .sheet-cta", { hasText: "读这条" }).click(); await C.waitForTimeout(1100);
check("不是菜谱的链接：说清楚为什么", /不是在教做菜：这是探店视频/.test(await C.locator(".sheet").innerText()));
await C.locator(".sheet textarea").fill("【芝士牛肉卷】 http://xhslink.com/abc 复制本条信息，打开小红书");
await C.locator(".sheet .sheet-cta", { hasText: "读这条" }).click(); await C.waitForTimeout(150);
// 读的时候关掉：底下有「正在读」；读好了变成「已加进菜谱」，点了打开这道菜
await C.locator(".sheet .sheet-close").last().click(); await C.waitForTimeout(100);
check("读的时候底下有「正在读小红书」", /正在读小红书/.test(await C.locator("#xhs-news").innerText()));
await C.waitForTimeout(1200);
check("读好了底下出「已加进菜谱」", /芝士牛肉卷」已加进菜谱/.test(await C.locator("#xhs-news").innerText()));
await C.locator("#xhs-news").screenshot({ path: `${SHOTS}/20-xhs-news.png` });
await C.locator("#xhs-news .xn-go").click(); await C.waitForTimeout(200);
check("点了提示打开这道菜，提示不再出现", await C.locator("#xhs-news").isHidden());
check("读好了自己进菜谱，直接打开这道菜", /芝士牛肉卷/.test(await C.locator(".sheet .ih-name").innerText().catch(() => "")) && await C.evaluate(() => { const d = MPStore.get("dish:芝士牛肉卷"); return !!d && d.link === "https://xhslink.com/abc" && d.steps.length === 2 && d.order < 0; }));
check("做法页有「看小红书原帖」", await C.locator(".sheet a", { hasText: "看小红书原帖" }).count() === 1);
await C.locator(".sheet").screenshot({ path: `${SHOTS}/19-xhs-import.png` });
// 再贴一次同一条（菜谱里已经有了）：不自动覆盖，给「用这条的做法替换」
await C.locator(".sheet .sheet-close").last().click();
await C.click("#menu-plus"); await C.click("#menu-link-btn");
await C.locator(".sheet textarea").fill("http://xhslink.com/abc");
await C.locator(".sheet .sheet-cta", { hasText: "读这条" }).click(); await C.waitForTimeout(1100);
check("已有同名菜：读好了给「用这条的做法替换」", await C.locator(".sheet .sheet-cta", { hasText: "用这条的做法替换" }).count() === 1);
await C.locator(".sheet .sheet-close", { hasText: "不加了" }).click();

// —— 第一批修的：数量合计、只点按钮才勾、同一道想吃合一张、人数写清、晚上先写今晚备 ——
const b1 = await phone("mom", NIGHT_TZ), B1 = b1.page;
const isoAt = (n) => B1.evaluate((n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }, n);
const T1 = await isoAt(1), T2 = await isoAt(2);
await B1.evaluate(([t1, t2]) => {
  MPStore.put("dish:番茄蛋测试", { name: "番茄蛋测试", meal: "dinner", cat: "egg", ings: ["番茄 3 个", "鸡蛋 2 个"], steps: ["炒"], prep: "番茄提前拿出来" });
  MPStore.put("dinner:" + t1, { dishes: ["番茄蛋测试"] }); MPStore.put("dinner:" + t2, { dishes: ["番茄蛋测试"] });
  MPStore.del("bought:番茄"); MPStore.del("noneed:番茄");
  MPStore.put("wish:b1-a", { person: "vicky", dish: "合并测试菜", level: 1, t: 1 });
  MPStore.put("wish:b1-b", { person: "dad", dish: "合并测试菜", level: 2, t: 2 });
  MPStore.put("home:" + t1 + ":chen", { bf: false, dn: false, v: false });
}, [T1, T2]);
await B1.waitForTimeout(300);
await B1.click("#nav-buy"); await B1.waitForTimeout(200);
if (!(await B1.locator("#buy-list").isVisible())) await B1.click("#buy-toggle");
const tomato = B1.locator("#buy-list .buy-row").filter({ has: B1.locator(".b-name", { hasText: /^番茄/ }) }).first();
const tomatoRow = await tomato.innerText();
check("两天各要 3 个番茄，买菜单写 6 个", /6 个/.test(tomatoRow) && !/3 个/.test(tomatoRow), tomatoRow.replace(/\n/g, " "));
await tomato.locator(".b-src").click(); await B1.waitForTimeout(150);
check("点用在哪几天，不会误勾", !/买好了/.test(await tomato.innerText()));
// 回归 ②（Dot、Codex）：只勾一笔，刷新后另一笔仍差 3 个；撤销后恢复差 6 个，两笔来源都在
await tomato.locator(".split-btn").click(); await B1.waitForTimeout(150);
check("几笔的东西可以分开勾，列出每一笔", (await B1.locator("#buy-list .buy-part").count()) === 2);
await B1.locator("#buy-list .buy-part").first().locator(".b-state").click(); await B1.waitForTimeout(200);
await B1.evaluate(() => MPStore.syncNow()); await B1.reload(); await B1.waitForTimeout(700);
await B1.click("#nav-buy"); await B1.waitForTimeout(200);
if (!(await B1.locator("#buy-list").isVisible())) await B1.click("#buy-toggle");
const tomato2 = B1.locator("#buy-list .buy-row").filter({ has: B1.locator(".b-name", { hasText: /^番茄/ }) }).first();
const afterOne = await tomato2.innerText();
check("回归 ②：只勾一笔，刷新后还差 3 个，整样不算买好", /还差 3 个/.test(afterOne) && !/✓ 买好了/.test(afterOne), afterOne.replace(/\n/g, " "));
await tomato2.locator(".split-btn").click(); await B1.waitForTimeout(150);
await B1.locator("#buy-list .buy-part.bought .b-state").first().click(); await B1.waitForTimeout(200);
const undone = await tomato2.innerText();
check("回归 ②：撤销那一笔，恢复差 6 个，两笔来源都在", /6 个/.test(undone) && !/还差/.test(undone) && (undone.match(/番茄蛋测试/g) || []).length === 2, undone.replace(/\n/g, " "));
// Codex 2a 第 4 项：共享购物清单里加同名「番茄」并勾掉，做菜要买的番茄不跟着变；刷新后也一样
await B1.locator("#shop-store-row button", { hasText: "Safeway" }).click();
await B1.fill("#costco-name", "番茄"); await B1.click("#costco-add-btn"); await B1.waitForTimeout(200);
await B1.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
await B1.locator("#costco-list .buy-row", { hasText: "番茄" }).first().locator(".b-state").click(); await B1.waitForTimeout(200);
await B1.evaluate(() => MPStore.syncNow()); await B1.reload(); await B1.waitForTimeout(700);
await B1.click("#nav-buy"); await B1.waitForTimeout(200);
if (!(await B1.locator("#buy-list").isVisible())) await B1.click("#buy-toggle");
const sepShop = await B1.locator("#costco-list .buy-row", { hasText: "番茄" }).first().innerText(), sepIng = await tomato2.innerText();
check("2a：共享清单里同名的番茄勾了，做菜要买的番茄还是两笔都没勾（刷新后）", /买好了/.test(sepShop) && /6 个/.test(sepIng) && !/还差/.test(sepIng) && !/✓ 买好了/.test(sepIng), (sepShop + " | " + sepIng).replace(/\n/g, " ").slice(0, 160));
await B1.evaluate(() => MPStore.list("co:").filter((x) => x.data.name === "番茄").forEach((x) => MPStore.del(x.id))); await B1.waitForTimeout(150);
await tomato2.locator(".split-btn").click(); await B1.waitForTimeout(150); // 刷新过，分笔要重新展开
await tomato2.locator(".b-state").first().click(); await B1.waitForTimeout(200);
check("整样一点，所有笔都算买好", /✓ 买好了/.test(await tomato2.innerText()) && (await B1.locator("#buy-list .buy-part.bought").count()) === 2);
await tomato2.locator(".b-state").first().click(); await B1.waitForTimeout(150);
await toWeek(B1); await B1.waitForTimeout(150);
await B1.click("#tab-cook"); await B1.waitForTimeout(250);
const tp = await B1.locator("#morning .tonight-prep").innerText().catch(() => "");
check("晚上打开照着做，最上面写今晚先备什么、还差几样", /今晚先备/.test(tp) && /番茄提前拿出来/.test(tp) && /还差 \d+ 样没买/.test(tp), tp.replace(/\n/g, " "));
{ const mt = await B1.locator("#morning").innerText(); // 前面别的测试可能在同一天加过客人（看跑测试的日子），人数不写死：家里三人在家，有客人就加上
check("照着做写清人数：预计几人、谁不在", /预计三人，小陈不在/.test(mt) || /预计[四五六七八九十]+人，小陈不在，客人 \d+ 位/.test(mt),mt.replace(/\n/g, " ").slice(0, 300)); }
await B1.click("#tab-plan"); await B1.waitForTimeout(200);
await B1.locator("#day-strip .day-chip").nth(1).click().catch(() => {}); await B1.waitForTimeout(150);
await B1.evaluate(() => { const b = document.querySelector("#dinner-plan .add-dish, #dinner-plan .plan-empty"); b && b.click(); });
await B1.waitForTimeout(200);
const mergeCards = B1.locator(".sheet .pick-card", { hasText: "合并测试菜" });
const mergeTxt = await B1.locator(".sheet").innerText();
check("两个人想吃同一道菜，挑菜时只出一张，写上两个人", (await mergeCards.count()) === 1 && /(Vicky、爸爸|爸爸、Vicky)想吃/.test(mergeTxt), (await mergeCards.count()) + "");
await B1.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
// Dot 的回归 ①：明早设成不在家，刷新以后还是不在家，也不会出「选早饭」
const b1c = await phone("chen", NIGHT_TZ), BC = b1c.page;
await BC.reload(); await BC.waitForTimeout(500); await toWeek(BC);
await BC.evaluate(() => MPStore.syncNow()); await BC.waitForTimeout(200);
await BC.evaluate(() => { const b = document.getElementById("fam-bf-toggle"); if (b && b.getAttribute("aria-expanded") !== "true") b.click(); });
await BC.waitForTimeout(150);
const awayRow = await BC.evaluate((t1) => { const d = Number(t1.slice(8)); const r = [...document.querySelectorAll("#fam-breakfast .d-row")].find((x) => new RegExp("(^|\\D)" + d + "日").test(x.innerText)); return r ? { t: r.innerText, btn: !!r.querySelector(".mini-btn") } : null; }, T1);
check("回归：明早设成不在家，刷新后还是不在家，没有「选早饭」", !!awayRow && /不在家/.test(awayRow.t) && !awayRow.btn, JSON.stringify(awayRow));
check("第一批测试手机没有脚本报错", b1.errors.length === 0 && b1c.errors.length === 0, b1.errors.concat(b1c.errors).join(" | "));
await b1.ctx.close(); await b1c.ctx.close();

// —— 第二批 2a：买菜一页两段；Costco 清单（和 Muse 同一份） ——
await M.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
await M.click("#nav-buy"); await M.waitForTimeout(200);
check("买菜页分两段：菜单和日常、Costco；没有「这一周每天」", /菜单和日常/.test(await M.locator("#view-buy").innerText()) && await M.locator("#costco-sec").isVisible() && !(await M.locator("#week-list").count()));
await M.fill("#costco-name", "厨房纸"); await M.fill("#costco-qty", "1 提"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
await M.fill("#costco-name", "厨房纸"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
check("Costco 说清同步到哪：连上家里写同一份，不说 Muse 看得到", /家里几部手机看到的是同一份/.test(await M.locator("#costco-note").innerText()) && !/Muse 也看得到/.test(await M.locator("#toast").innerText().catch(() => "")));
check("Costco 加一样；同名没买的不会加第二条", (await M.locator("#costco-list .buy-row", { hasText: "厨房纸" }).count()) === 1 && /妈妈 加的/.test(await M.locator("#costco-list").innerText()));
await syncBoth(M, C);
await C.click("#nav-buy"); await C.waitForTimeout(200);
check("同步：小陈也看到 Costco 的厨房纸", /厨房纸/.test(await C.locator("#costco-list").innerText()));
await C.locator("#costco-list .buy-row", { hasText: "厨房纸" }).locator(".b-state").click(); await C.waitForTimeout(150);
await syncBoth(C, M);
check("小陈勾了买好，妈妈那边也是买好；没被删掉", /买好了/.test(await M.locator("#costco-list .buy-row", { hasText: "厨房纸" }).innerText()));
const coId = [...db.keys()].find((k) => k.startsWith("co:") && db.get(k).data && db.get(k).data.name === "厨房纸");
await M.locator("#costco-list .buy-row", { hasText: "厨房纸" }).locator(".custom-del", { hasText: "删掉" }).click(); await M.waitForTimeout(150);
await syncBoth(M, C);
check("删掉 Costco 的一样：留删除标记，别的手机也拿掉", !!coId && db.get(coId).deleted === true && !(/厨房纸/.test(await C.locator("#costco-list").innerText())));
await M.locator("#view-buy").screenshot({ path: `${SHOTS}/21-buy-costco.png` }).catch(() => {});
const loc = await (await browser.newContext({ ...devices["iPhone 13"], locale: "zh-CN" })).newPage();
await loc.goto(`${BASE}/?me=mom`); await loc.waitForTimeout(500);
await loc.evaluate(() => document.getElementById("nav-buy").click()); await loc.waitForTimeout(200);
check("没连上家里：Costco 写「只存在这部手机」", /只存在这部手机/.test(await loc.locator("#costco-note").innerText()));
check("返工⑥：没连上和清单是空的分开说", /没连上家里/.test(await loc.locator("#costco-note").innerText()) && /清单是空的/.test(await loc.locator("#costco-list").innerText()));
await loc.context().close();
// 返工⑥：共享购物清单——按店折叠、保留「未指定」、换店是改同一条不重复加
check("走查截图 5、11：「共享购物清单」标题没有浅蓝底条，跟首页一样纸色", await M.evaluate(() => { const t = document.querySelector("#costco-sec > .sec-title"); if (!t) return false; const b = getComputedStyle(t).backgroundColor; return b === "rgba(0, 0, 0, 0)" || b === "transparent"; }));
check("返工⑥：买菜页标题「共享购物清单」", /共享购物清单/.test(await M.locator("#view-buy .day-head").innerText()));
await M.locator("#shop-store-row button", { hasText: "Safeway" }).click();
await M.fill("#costco-name", "鸡蛋"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
await M.locator("#shop-store-row button", { hasText: "未指定" }).click();
await M.fill("#costco-name", "电池"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
const shopHd = (await M.locator("#costco-list .shop-hd b").allInnerTexts());
check("返工⑥：按店分组，「未指定」在最后", shopHd.includes("Safeway") && shopHd[shopHd.length - 1] === "未指定", shopHd.join("/"));
await M.locator("#shop-store-row button", { hasText: "Costco" }).click();
await M.fill("#costco-name", "鸡蛋"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
const eggs = [...db.values()].length >= 0 && await M.evaluate(() => MPStore.list("co:").filter((x) => x.data.name === "鸡蛋" && !x.data.bought).map((x) => x.data.store));
check("返工⑥：同名换了店是改那一条，不重复加", eggs.length === 1 && eggs[0] === "Costco", JSON.stringify(eggs));
await M.locator('#costco-list .shop-hd[data-store="Costco"]').click(); await M.waitForTimeout(100);
check("返工⑥：点店名能收起", (await M.locator("#costco-list .buy-row", { hasText: "鸡蛋" }).count()) === 0 && /展开/.test(await M.locator('#costco-list .shop-hd[data-store="Costco"]').innerText()));
await M.locator('#costco-list .shop-hd[data-store="Costco"]').click(); await M.waitForTimeout(100);
await M.locator("#costco-list .buy-row", { hasText: "电池" }).locator(".shop-mv").click(); await M.waitForTimeout(100);
await M.locator(".sheet .shop-stores button", { hasText: "Safeway" }).click(); await M.waitForTimeout(150);
// Codex #140646：同名份量不一样，先问保留哪个，写清目标店，可以不改
await M.locator("#shop-store-row button", { hasText: "未指定" }).click();
await M.fill("#costco-name", "牛奶"); await M.fill("#costco-qty", "2 盒"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
await M.locator("#shop-store-row button", { hasText: "Costco" }).click();
await M.fill("#costco-name", "牛奶"); await M.fill("#costco-qty", "1 盒"); await M.click("#costco-add-btn"); await M.waitForTimeout(150);
const askTxt = await M.locator(".sheet").innerText();
check("返工⑥：跨店份量不同先问「未指定 已有牛奶 2 盒 / 要移到 Costco 吗？」", /未指定 已有牛奶 2 盒/.test(askTxt) && /要移到 Costco 吗/.test(askTxt) && /移过去，保留 2 盒/.test(askTxt) && /移过去，改为 1 盒/.test(askTxt), askTxt.replace(/\n/g, " ").slice(0, 100));
await M.locator(".sheet .sheet-close", { hasText: "不改了" }).click(); await M.waitForTimeout(100);
check("返工⑥：点「不改了」输入还在，方便改错", (await M.inputValue("#costco-name")) === "牛奶" && (await M.inputValue("#costco-qty")) === "1 盒");
await M.click("#costco-add-btn"); await M.waitForTimeout(150);
await M.locator(".sheet .shop-q-new").click(); await M.waitForTimeout(150);
const milk = await M.evaluate(() => MPStore.list("co:").filter((x) => x.data.name === "牛奶" && !x.data.bought).map((x) => x.data.qty + "@" + x.data.store));
check("返工⑥：选「改为 1 盒」只剩一条 1 盒，在 Costco", milk.length === 1 && milk[0] === "1 盒@Costco", JSON.stringify(milk));
check("返工⑥：输入框和语音按钮叫「要买的东西」", (await M.locator("#costco-name").getAttribute("aria-label")) === "要买的东西" && /^说话输入要买的东西$/.test(await M.locator("#costco-voice").getAttribute("aria-label")));
check("返工⑥：「换店」改到别的店", await M.evaluate(() => MPStore.list("co:").filter((x) => x.data.name === "电池").map((x) => x.data.store).join()) === "Safeway");

// —— 返工⑦：书签和信笺 ——
const bmDay = await M.evaluate(() => { const t = new Date(), d = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); const old = MPStore.get("dinner:" + d); MPStore.put("dinner:" + d, { dishes: ["红烧肉"] }); return { d, old }; });
await syncBoth(M, C);
await C.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
await C.click("#nav-today"); await C.waitForTimeout(150);
await C.locator("#home-root .hm-days button").nth(0).click(); await C.waitForTimeout(150);
const sbBtn = C.locator('#home-root .bm-sb[data-name="红烧肉"]');
check("书签：家里人今天这顿有「夹一枚书签」", await sbBtn.isVisible());
await sbBtn.click(); await C.waitForTimeout(150);
const bmSheet = await C.locator(".sheet").innerText();
check("书签：写的单子「你说，小宝写」，有现成句子", /夹一枚书签/.test(bmSheet) && /你说，小宝写/.test(bmSheet) && /红烧肉，下次还要/.test(bmSheet) && /小陈说的/.test(bmSheet));
await C.fill("#bm-text", "妈妈今天的肉真香");
await C.locator(".sheet .sheet-cta", { hasText: "写好了" }).click(); await C.waitForTimeout(150);
check("书签：正文只放原话（「妈妈」换「姥姥」、补句号），不加称呼和「X说」", (await C.locator(".sheet .bm-ht").innerText()).trim() === "姥姥今天的肉真香。", await C.locator(".sheet .bm-ht").innerText());
check("书签：谁说的写在落款「爸爸说，小宝写」", /爸爸说，小宝写/.test(await C.locator(".sheet .bm-paper footer").innerText()));
check("书签：有一张简笔画", (await C.locator(".sheet .bm-dd svg.doo").count()) === 1);
await C.locator(".sheet .bm-ok").click(); await C.waitForTimeout(150);
await syncBoth(C, M);
await M.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
await M.click("#nav-today"); await M.waitForTimeout(150);
await M.locator("#home-root .hm-days button").nth(0).click(); await M.waitForTimeout(150);
check("书签：妈妈首页有收件箱「小宝夹了一枚书签 / 爸爸的话」", /小宝夹了一枚书签/.test(await M.locator("#home-root .bm-ib").innerText()) && /爸爸的话/.test(await M.locator("#home-root .bm-ib").innerText()));
check("书签：那道菜下面能抽出来看", await M.locator('#home-root .bm-pk[data-name="红烧肉"]').isVisible());
await M.locator("#home-root .bm-ib").click(); await M.waitForTimeout(150);
check("书签：信笺写着原话，落款写谁说的", (await M.locator(".sheet .bm-ht").innerText()).trim() === "姥姥今天的肉真香。" && /爸爸说，小宝写/.test(await M.locator(".sheet .bm-paper footer").innerText()));
await M.screenshot({ path: `${SHOTS}/28-bookmark.png` });
await M.locator(".sheet .bm-take").click(); await M.waitForTimeout(150);
check("书签：妈妈点「收好」，收件箱没了，记录标已读", !(await M.locator("#home-root .bm-ib").count()) && await M.evaluate(() => MPStore.list("note:").every((x) => x.data.ok)));
await M.locator('#home-root .bm-pk[data-name="红烧肉"]').click(); await M.waitForTimeout(150);
check("书签：已读回头看，按钮写「返回菜品」", (await M.locator(".sheet .sheet-close", { hasText: "返回菜品" }).count()) === 1 && !(await M.locator(".sheet .sheet-close", { hasText: "先不看了" }).count()));
await M.locator(".sheet .sheet-close", { hasText: "返回菜品" }).click(); await M.waitForTimeout(100);
await M.evaluate(({ d, old }) => { if (old) MPStore.put("dinner:" + d, old); else MPStore.del("dinner:" + d); }, bmDay);
check("新页面生成照片、导入都带 cap: path，一次都没被拦（只有测试里那次旧页面请求被拦）", aiCalls.photo.length > 0 && aiCalls.oldPhoto === 1 && (aiCalls.importCap || []).filter((c) => c !== "path").length === 1, JSON.stringify({ photo: aiCalls.photo.length, old: aiCalls.oldPhoto, imp: aiCalls.importCap }));
// —— 照片记录保护（小管家 #141964）：旧页面写的 pending 盖不掉已有 path；新页面换图照样成功；状态记在 photojob:* ——
await M.evaluate(() => MPStore.put("photo:照片保护测试", { path: "f0123456789abcdef01234567/guard.jpg", ai: true, t: Date.now() }));
await syncBoth(M, C);
const g0 = photoGuardHits;
// 模拟旧页面：直接调 mp_push，不带 base（旧前端就是这么推的）
const rawPush = (page, items) => page.evaluate(async (its) => { const c = window.MP_CONFIG; const r = await fetch(c.supabaseUrl + "/rest/v1/rpc/mp_push", { method: "POST", headers: { "Content-Type": "application/json", apikey: c.supabaseKey }, body: JSON.stringify({ h: MPStore.household(), items: its }) }); return r.status; }, items);
await rawPush(C, [{ id: "photo:照片保护测试", data: { pending: true, t: Date.now(), dev: "旧页面" }, by: "chen" }]);
await syncBoth(C, M); await syncBoth(C, M);
check("照片保护：旧页面写的 pending 盖不掉库里已有的 path", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard.jpg" && photoGuardHits > g0);
check("照片保护：被拒的手机拉回库里的有效记录", await C.evaluate(() => (MPStore.get("photo:照片保护测试") || {}).path === "f0123456789abcdef01234567/guard.jpg"), JSON.stringify(await C.evaluate(() => MPStore.get("photo:照片保护测试"))));
await M.evaluate(() => MPStore.put("photo:照片保护测试", { path: "f0123456789abcdef01234567/guard2.jpg", ai: true, t: Date.now() }));
await syncBoth(M, C);
check("照片保护：新页面换图（带 path）照样成功", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard2.jpg");
// #141995 ④ 分阶段：生成中、失败时各查一次——状态在 photojob:*，原图不变
await M.evaluate(() => MPStore.put("photojob:照片保护测试", { pending: true, t: Date.now(), dev: "新版" }));
await syncBoth(M, C);
check("照片保护：生成中——状态在 photojob（pending），原图不变", db.get("photojob:照片保护测试").data.pending === true && db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard2.jpg");
await rawPush(M, [{ id: "photojob:照片保护测试", data: { failed: true, t: Date.now() }, by: "ai" }]); // 跟 mp-ai 失败时写的一样
await syncBoth(M, C);
check("照片保护：失败时——状态在 photojob（failed），原图不变", db.get("photojob:照片保护测试").data.failed === true && db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard2.jpg");
check("照片保护：新版把「正在画」记在 photojob:*，不写进 photo:*", ![...db.values()].some((x) => x.id.startsWith("photo:") && x.data && x.data.pending && x.data.dev !== "旧页面"));
// #141995 ③ 有效看值不看键：path、src 是空串或 null 的写入，冲不掉有效图
await rawPush(C, [{ id: "photo:照片保护测试", data: { path: "", src: null, t: Date.now() }, by: "chen" }]);
await rawPush(C, [{ id: "photo:照片保护测试", data: { path: null, src: "", t: Date.now() }, by: "chen", base: "" }]);
await syncBoth(C, M);
check("照片保护：path / src 是空串或 null 的写入，冲不掉有效图", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard2.jpg");
// #141995 ②：内容版本 _ver 跟拉取时间分开——旧 pending 被拒（只刷新拉取时间）后，看着原版本的新页面照样能主动换图
const verBefore = db.get("photo:照片保护测试").data._ver;
await rawPush(C, [{ id: "photo:照片保护测试", data: { pending: true, t: Date.now(), dev: "旧页面" }, by: "chen" }]);
check("照片保护：旧 pending 被拒后，内容版本 _ver 不变（只刷新拉取时间）", db.get("photo:照片保护测试").data._ver === verBefore && db.get("photo:照片保护测试").at !== verBefore);
await rawPush(C, [{ id: "photo:照片保护测试", data: { src: "data:image/gif;base64,R0lGODlhAQABAAAAACw=", t: Date.now() }, by: "chen", base: verBefore }]);
await syncBoth(C, M);
check("照片保护：旧 pending 被拒后，依据原版本的新页面主动换图照样成功", /^data:image/.test(db.get("photo:照片保护测试").data.src || ""));
await M.evaluate(() => MPStore.put("photo:照片保护测试", { path: "f0123456789abcdef01234567/guard2.jpg", ai: true, t: Date.now() }));
await syncBoth(M, C);
// Codex #141985：旧页离线时排队的过期 src，重连后盖不回新 path；看着当前图手动换照片（带当前 base）照常能写
// 离线时排队的写入，base 是当时拉到的旧内容版本；这期间别的手机换成了新 path，重连后这条才推上去
const staleBase = db.get("photo:照片保护测试").data._ver;
await M.evaluate(() => MPStore.put("photo:照片保护测试", { path: "f0123456789abcdef01234567/guard3.jpg", ai: true, t: Date.now() }));
await syncBoth(M); await M.waitForTimeout(100);
await rawPush(C, [{ id: "photo:照片保护测试", data: { src: "https://旧公开地址/old.jpg", t: Date.now() }, by: "chen", base: staleBase }]);
await syncBoth(C, M); await syncBoth(C, M);
check("照片保护：旧页离线排队的过期 src，重连后盖不回新 path", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard3.jpg" && !db.get("photo:照片保护测试").data.src, JSON.stringify(db.get("photo:照片保护测试").data));
// #142020 ①：过期的 path（离线排队的旧图）也盖不回新图
await rawPush(C, [{ id: "photo:照片保护测试", data: { path: "f0123456789abcdef01234567/stale-old.jpg", ai: true, t: Date.now() }, by: "chen", base: staleBase }]);
await syncBoth(C, M);
check("照片保护：过期 path（base 对不上）也盖不回新图", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard3.jpg", JSON.stringify(db.get("photo:照片保护测试").data));
await rawPush(C, [{ id: "photo:照片保护测试", data: { path: "f0123456789abcdef01234567/nobase.jpg", ai: true, t: Date.now() }, by: "chen" }]);
await syncBoth(C, M);
check("照片保护：库里有 _ver 时，没带 base 的 path 写入也不覆盖（客户端走不了服务端那条路）", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard3.jpg");
check("照片保护：重连的那部手机拉回新 path", await C.evaluate(() => (MPStore.get("photo:照片保护测试") || {}).path === "f0123456789abcdef01234567/guard3.jpg"));
await C.evaluate(() => MPStore.put("photo:照片保护测试", { src: "data:image/gif;base64,R0lGODlhAQABAAAAACw=", t: Date.now() })); // 看着当前图手动换照片
await syncBoth(C, M);
check("照片保护：看着当前图手动换照片（带当前 base）照常能写", /^data:image/.test(db.get("photo:照片保护测试").data.src || "") && pushBases.some(Boolean));
// #142003 ④ 精度：拉取后马上带 base 手动换照片要能写；推上去的 base 跟库里 _ver 一字不差
await syncBoth(M, C);
const verNow = db.get("photo:照片保护测试").data._ver, nb = pushBases.length;
await C.evaluate(() => MPStore.put("photo:照片保护测试", { src: "data:image/gif;base64,R0lGODlhAQABAAAAACx=", t: Date.now() }));
await syncBoth(C, M);
check("照片保护：拉取后马上带 base 手动换照片能写，base 跟库里 _ver 一字不差", pushBases.slice(nb).includes(verNow) && /ACx=$/.test(db.get("photo:照片保护测试").data.src || ""), JSON.stringify({ verNow, sent: pushBases.slice(nb) }));
// #142002 ② / #142004：真实离线队列——这部手机推不上去时改了图（排队，base 是编辑时的版本），另一部换了新图，恢复后推上去盖不回去
await M.evaluate(() => MPStore.put("photo:照片保护测试", { path: "f0123456789abcdef01234567/guard4.jpg", ai: true, t: Date.now() }));
await syncBoth(M, C);
await C.evaluate(() => { window.__realFetch = window.fetch; window.fetch = (u, o) => (/\/rpc\/mp_push$/.test(String(u)) ? Promise.reject(new TypeError("模拟断网")) : window.__realFetch(u, o)); });
await C.evaluate(() => MPStore.put("photo:照片保护测试", { src: "https://旧公开地址/offline.jpg", t: Date.now() })); // 断网时改的，进了排队
await C.waitForTimeout(300);
await M.evaluate(() => MPStore.put("photo:照片保护测试", { path: "f0123456789abcdef01234567/guard5.jpg", ai: true, t: Date.now() }));
await syncBoth(M);
await C.evaluate(() => { window.fetch = window.__realFetch; });
await syncBoth(C, M); await syncBoth(C, M);
check("照片保护：真实离线队列——恢复后排队的旧编辑盖不回别人刚换的新图", db.get("photo:照片保护测试").data.path === "f0123456789abcdef01234567/guard5.jpg" && !db.get("photo:照片保护测试").data.src, JSON.stringify(db.get("photo:照片保护测试").data));
check("照片保护：真实离线队列——那部手机最后拿回新图", await C.evaluate(() => (MPStore.get("photo:照片保护测试") || {}).path === "f0123456789abcdef01234567/guard5.jpg"));
// #142024 ⑤：mp-ai 画图期间有人手动换了图，画好的结果迟到也不能盖掉（开始时记标记，写回时比对）
const rpcCall = (page, fn, args) => page.evaluate(async ([f, a]) => { const c = window.MP_CONFIG; const r = await fetch(c.supabaseUrl + "/rest/v1/rpc/" + f, { method: "POST", headers: { "Content-Type": "application/json", apikey: c.supabaseKey }, body: JSON.stringify(Object.assign({ h: MPStore.household() }, a)) }); return r.json(); }, [fn, args]);
// 起点一：原来有图
const mk0 = await rpcCall(M, "mp_photo_marker", { item_id: "photo:照片保护测试" }); // 画图开始：记下现在的标记
await C.evaluate(() => MPStore.put("photo:照片保护测试", { src: "data:image/gif;base64,R0lGODlhAQABAAAAACy=", t: Date.now() })); // 画的期间，小陈手动换了图
await syncBoth(C, M);
const late0 = await rpcCall(M, "mp_push_server", { items: [{ id: "photo:照片保护测试", data: { path: "f0123456789abcdef01234567/late-ai.jpg", ai: true, t: Date.now() }, by: "ai", expect: mk0 }] }); // 画好的结果迟到
check("照片保护（原来有图）：画图期间手动换了图，迟到的结果不写，库里还是手动那张，回 skipped", /ACy=$/.test(db.get("photo:照片保护测试").data.src || "") && !db.get("photo:照片保护测试").data.path && (late0.skipped || []).includes("photo:照片保护测试"), JSON.stringify(late0));
// 起点二：原来没图
const mk1 = await rpcCall(M, "mp_photo_marker", { item_id: "photo:画图没图测试" });
await C.evaluate(() => MPStore.put("photo:画图没图测试", { src: "data:image/gif;base64,R0lGODlhAQABAAAAACz=", t: Date.now() })); // 画的期间手动放了一张
await syncBoth(C, M);
const late1 = await rpcCall(M, "mp_push_server", { items: [{ id: "photo:画图没图测试", data: { path: "f0123456789abcdef01234567/new-ai.jpg", ai: true, t: Date.now() }, by: "ai", expect: mk1 }] });
check("照片保护（原来没图）：画图期间手动放了图，迟到的结果不写，回 skipped", mk1 === "none" && /ACz=$/.test(db.get("photo:画图没图测试").data.src || "") && (late1.skipped || []).includes("photo:画图没图测试"), JSON.stringify(late1));
// 刷新后显示的也是手动那张
await C.reload(); await C.waitForTimeout(600);
check("照片保护：刷新后这部手机显示的是手动换的那张", await C.evaluate(() => /ACy=$/.test((MPStore.get("photo:照片保护测试") || {}).src || "") && /ACz=$/.test((MPStore.get("photo:画图没图测试") || {}).src || "")));
// #142092 ⑧：原来没图，生成期间手动加了图——在 mp-ai 写库之前把生成停住，手动图写进去再放行
await C.evaluate(() => MPStore.del("photo:红烧带鱼")); await syncBoth(C, M);
armPhotoGate("红烧带鱼");
await C.click("#nav-menu"); await C.waitForTimeout(150);
await C.locator("#menu-tabs button", { hasText: "晚饭" }).click();
await C.locator("#menu-list .menu-row", { hasText: "红烧带鱼" }).first().click(); await C.waitForTimeout(150);
if (!(await C.locator(".sheet .rec-grid").isVisible())) await C.locator(".sheet .rec-more").click();
await C.locator(".sheet .mini-btn", { hasText: "AI 画一张" }).click();
await photoGate.startedP; // 生成已经开始、记了标记，停在写库之前
await M.evaluate(() => MPStore.put("photo:红烧带鱼", { src: "data:image/gif;base64,R0lGODlhAQABAAAAACw=", t: Date.now() })); // 期间妈妈手动放了一张
await syncBoth(M); await M.waitForTimeout(100);
photoGate.release(); // 放行：生成继续写库
await C.waitForTimeout(400);
check("照片保护（原来没图，生成期间手动加图）：手机收到 stale 提示", /照片已经换过了/.test(await C.locator("#toast").innerText()), await C.locator("#toast").innerText());
check("照片保护（原来没图，生成期间手动加图）：库里是手动那张", /ACw=$/.test((db.get("photo:红烧带鱼") || { data: {} }).data.src || "") && !(db.get("photo:红烧带鱼").data.path));
await C.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
await C.reload(); await C.waitForTimeout(600);
check("照片保护（原来没图，生成期间手动加图）：刷新后显示的也是手动那张", await C.evaluate(() => { const p = MPStore.get("photo:红烧带鱼") || {}; return /ACw=$/.test(p.src || "") && !p.path; }));
photoGate.name = null;
await M.evaluate(() => MPStore.del("photo:红烧带鱼")); await syncBoth(M, C);
// 原来没图、期间没人动，照常写
const mk2 = await rpcCall(M, "mp_photo_marker", { item_id: "photo:画图没人动测试" });
const ok2 = await rpcCall(M, "mp_push_server", { items: [{ id: "photo:画图没人动测试", data: { path: "f0123456789abcdef01234567/ok-ai.jpg", ai: true, t: Date.now() }, by: "ai", expect: mk2 }] });
check("照片保护：原来没图、期间没人动，画好照常写，没有 skipped", mk2 === "none" && db.get("photo:画图没人动测试").data.path === "f0123456789abcdef01234567/ok-ai.jpg" && !(ok2.skipped || []).length);
// 无图并发：两个结果都带 expect=none 同时到，只有先到的写上（后到的撞上已有图，不写）
const mk3 = await rpcCall(M, "mp_photo_marker", { item_id: "photo:画图并发测试" });
const [ra, rb] = await Promise.all([
  rpcCall(M, "mp_push_server", { items: [{ id: "photo:画图并发测试", data: { path: "f0123456789abcdef01234567/a.jpg", ai: true }, by: "ai", expect: mk3 }] }),
  rpcCall(C, "mp_push_server", { items: [{ id: "photo:画图并发测试", data: { path: "f0123456789abcdef01234567/b.jpg", ai: true }, by: "ai", expect: mk3 }] })]);
check("照片保护：原来没图、两个结果同时到，只写上一个，另一个回 skipped", ((ra.skipped || []).length + (rb.skipped || []).length) === 1);
// #142066 ②：老记录（没 _ver）标记按内容算，旧页面 pending 被拒刷新了时间，标记不变，AI 结果照常写
db.set("photo:老记录测试", { id: "photo:老记录测试", data: { path: "f0123456789abcdef01234567/legacy.jpg", ai: true }, deleted: false, by: "ai", at: tick() });
const mk4 = await rpcCall(M, "mp_photo_marker", { item_id: "photo:老记录测试" });
await rawPush(C, [{ id: "photo:老记录测试", data: { pending: true, t: Date.now() }, by: "chen" }]); // 被拒，只刷新时间
const ok4 = await rpcCall(M, "mp_push_server", { items: [{ id: "photo:老记录测试", data: { path: "f0123456789abcdef01234567/legacy-new.jpg", ai: true }, by: "ai", expect: mk4 }] });
check("照片保护：老记录被旧页面推 pending（拒写刷新时间）后，标记不变，AI 结果照常写", /^c:/.test(mk4) && db.get("photo:老记录测试").data.path === "f0123456789abcdef01234567/legacy-new.jpg" && !(ok4.skipped || []).length, mk4 + " " + JSON.stringify(ok4));
// #142077 ②：base 相等、但 path 和 src 都是空的写入，也盖不掉原图
const curVer = db.get("photo:老记录测试").data._ver;
await rawPush(C, [{ id: "photo:老记录测试", data: { path: "", src: "", t: Date.now() }, by: "chen", base: curVer }]);
check("照片保护：base 相等但写进来的是空的（没 path 没 src），原图保留", db.get("photo:老记录测试").data.path === "f0123456789abcdef01234567/legacy-new.jpg");
// —— #142101、#142107、#142110：两个生成同时从没图开始、期间加图又删、删后重画、删除打 _ver、一批 id 重复 ——
// 这些请求会故意拿到 409 / 400，放在另开的页里发，不算两部手机的脚本报错
const TM = await mom.ctx.newPage(); await TM.goto(M.url()); await TM.waitForTimeout(400);
const TC = await chen.ctx.newPage(); await TC.goto(C.url()); await TC.waitForTimeout(400);
const aiPhoto = (page, name, tag) => page.evaluate(async ([n, t]) => { const c = window.MP_CONFIG; const r = await fetch(c.supabaseUrl + "/functions/v1/mp-ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ h: MPStore.household(), task: "photo", manual: true, cap: "path", name: n, tag: t }) }); return { s: r.status, j: await r.json() }; }, [name, tag]);
const waitGate = async (n) => { for (let i = 0; i < 200 && (photoGate.count || 0) < n; i++) await M.waitForTimeout(20); return (photoGate.count || 0) >= n; };
// #142101 ②：原来没图，两个生成一起开始、一起放行：只有一个写上，另一个回 409 stale、skipped 指向它；刷新后两部手机都是赢的那张
armPhotoGate("并发生成测试");
const pA = aiPhoto(TM, "并发生成测试", "a"), pB = aiPhoto(TC, "并发生成测试", "b");
const bothStarted = await waitGate(2);
photoGate.release();
const [gA, gB] = await Promise.all([pA, pB]);
const win = [gA, gB].find((g) => g.s === 200), lose = [gA, gB].find((g) => g.s === 409);
check("并发生成（原来没图）：两个都开始了、都记的是 'none'，放行后只有一个成功", bothStarted && !!win && !!lose, JSON.stringify([gA.s, gB.s]));
check("并发生成（原来没图）：另一个回 409 stale，skipped 指向这道菜", !!lose && lose.j.error === "stale" && (lose.j.skipped || []).includes("photo:并发生成测试"), JSON.stringify(lose && lose.j));
check("并发生成（原来没图）：库里是赢的那张", !!win && db.get("photo:并发生成测试").data.path === win.j.path);
await C.reload(); await M.reload(); await C.waitForTimeout(600);
check("并发生成（原来没图）：刷新后两部手机显示的都是赢的那张", !!win && (await Promise.all([M, C].map((p) => p.evaluate(() => (MPStore.get("photo:并发生成测试") || {}).path)))).every((x) => x === win.j.path));
// #142110 ①：删除也打 _ver，标记变成 'del:'||_ver
await M.evaluate(() => MPStore.del("photo:并发生成测试")); await syncBoth(M);
const delRec = db.get("photo:并发生成测试");
const mkDel = await rpcCall(TM, "mp_photo_marker", { item_id: "photo:并发生成测试" });
check("删除打 _ver：删掉的照片记录也有新的 _ver，标记是 'del:'+_ver", delRec.deleted && !!(delRec.data || {})._ver && mkDel === "del:" + delRec.data._ver, mkDel);
db.set("photo:老删除测试", { id: "photo:老删除测试", data: {}, deleted: true, by: "mom", at: tick() });
check("老的删除记录（没 _ver）标记是 'del:legacy'，不等于 'none'", (await rpcCall(TM, "mp_photo_marker", { item_id: "photo:老删除测试" })) === "del:legacy");
// #142110 ④ / #142107：原来没图，生成期间加图又删掉 → 放行 → stale，刷新后还是没图
armPhotoGate("加了又删测试");
const pD = aiPhoto(TC, "加了又删测试", "d");
await waitGate(1);
await M.evaluate(() => MPStore.put("photo:加了又删测试", { src: "data:image/gif;base64,R0lGODlhAQABAAAAACv=", t: Date.now() })); await syncBoth(M);
await M.evaluate(() => MPStore.del("photo:加了又删测试")); await syncBoth(M);
photoGate.release();
const gD = await pD;
check("加了又删（原来没图）：放行后回 409 stale，skipped 指向这道菜", gD.s === 409 && (gD.j.skipped || []).includes("photo:加了又删测试"), JSON.stringify(gD));
check("加了又删（原来没图）：库里还是删掉的状态，没被 AI 图写上", db.get("photo:加了又删测试").deleted && !(db.get("photo:加了又删测试").data || {}).path);
await C.reload(); await C.waitForTimeout(600);
check("加了又删（原来没图）：刷新后还是没图", await C.evaluate(() => { const p = MPStore.get("photo:加了又删测试"); return !p || (!p.path && !p.src); }));
// 删除之后用户重新点生成（从删除版本开始，期间没人动）→ 成功
armPhotoGate("加了又删测试");
const pR = aiPhoto(TC, "加了又删测试", "r");
await waitGate(1);
photoGate.release();
const gR = await pR;
photoGate.name = null;
check("删除后重新生成（从删除版本开始）：成功写上", gR.s === 200 && db.get("photo:加了又删测试").data.path === gR.j.path && !db.get("photo:加了又删测试").deleted, JSON.stringify(gR));
// #142107：一批里同一个 id 出现两次，整批拒，两条都不写（不去重、不挑一个）
const dup0 = dupRejects;
const dupSt = await TC.evaluate(async () => { const c = window.MP_CONFIG; const r = await fetch(c.supabaseUrl + "/rest/v1/rpc/mp_push", { method: "POST", headers: { "Content-Type": "application/json", apikey: c.supabaseKey }, body: JSON.stringify({ h: MPStore.household(), items: [{ id: "note:重复测试", data: { a: 1 }, by: "chen" }, { id: "note:另一条测试", data: { b: 1 }, by: "chen" }, { id: "note:重复测试", data: { a: 2 }, by: "chen" }] }) }); return r.status; });
const dupSrv = await TM.evaluate(async () => { const c = window.MP_CONFIG; const r = await fetch(c.supabaseUrl + "/rest/v1/rpc/mp_push_server", { method: "POST", headers: { "Content-Type": "application/json", apikey: c.supabaseKey }, body: JSON.stringify({ h: MPStore.household(), items: [{ id: "photo:重复测试", data: { path: "f0123456789abcdef01234567/d1.jpg" }, by: "ai", expect: "none" }, { id: "photo:重复测试", data: { path: "f0123456789abcdef01234567/d2.jpg" }, by: "ai", expect: "none" }] }) }); return r.status; });
check("一批 id 重复：mp_push 整批拒，重复的和不重复的都没写", dupSt === 400 && !db.has("note:重复测试") && !db.has("note:另一条测试"), String(dupSt));
check("一批 id 重复：mp_push_server 整批拒，一条都没写", dupSrv === 400 && !db.has("photo:重复测试") && dupRejects === dup0 + 2, String(dupSrv));
await TM.close(); await TC.close();
await M.evaluate(() => ["photo:照片保护测试", "photo:画图没图测试", "photo:画图没人动测试", "photo:画图并发测试", "photo:老记录测试", "photo:加了又删测试"].forEach((k) => MPStore.del(k)));
db.delete("photo:老删除测试");
// —— 写入开关（小管家 #141939）：测的是正式函数用的同一份 supabase/functions/_shared/write-switch.js ——
const { writeGate } = await import(new URL("../supabase/functions/_shared/write-switch.js", import.meta.url).href);
const fakeSecrets = (rows) => async (k) => (k in rows ? rows[k] : null);
const gateRes = async (rows) => Promise.all(["photo", "import", "tts"].map((w) => writeGate(w, rows === "throw" ? async () => { throw new Error("db down"); } : fakeSecrets(rows))));
const allPaused = (arr) => arr.every((g) => g && g.status === 503 && g.body.error === "paused");
check("写入开关：没有配置时，生成照片、导入、新录音都暂停", allPaused(await gateRes({})));
check("写入开关：读配置出错时，三种写入都暂停", allPaused(await gateRes("throw")));
check("写入开关：设成 off 或别的值，都暂停", allPaused(await gateRes({ "write:photos": "off", "write:tts": "yes" })));
const onlyPhotos = await gateRes({ "write:photos": "on" });
check("写入开关：照片、录音分开——只开照片，照片和导入放行，录音还暂停", onlyPhotos[0] === null && onlyPhotos[1] === null && onlyPhotos[2] && onlyPhotos[2].body.error === "paused");
const onlyTts = await gateRes({ "write:tts": "on" });
check("写入开关：只开录音、照片关——录音放行，生成照片和导入还是 503", onlyTts[2] === null && onlyTts[0] && onlyTts[0].status === 503 && onlyTts[1] && onlyTts[1].status === 503);
const unknown = await Promise.all(["upload", "", "photos", "__proto__"].map((w) => writeGate(w, fakeSecrets({ "write:photos": "on", "write:tts": "on" }))));
check("写入开关：开关都开着，没列出的任务名照样拒（未知任务默认关）", allPaused(unknown));
const bothOn = await gateRes({ "write:photos": "on", "write:tts": "on" });
check("写入开关：两个都开，三种写入都放行", bothOn.every((g) => g === null));
// —— 挪旧图脚本的纯函数（小管家 #149612）：supabase/scripts/migrate-photos-lib.mjs ——
{
  const L = await import(new URL("../supabase/scripts/migrate-photos-lib.mjs", import.meta.url).href);
  const SU = "https://x.supabase.co", HH = "fam123";
  const pub = (p) => SU + "/storage/v1/object/public/mp-photos/" + p;
  check("挪旧图：本家旧目录的公开地址认得出桶路径（带编码、带 ?query 也行）", L.oldPathOf(pub("fam123/ab%20c.jpg?t=1"), SU + "/", HH).path === "fam123/ab c.jpg");
  check("挪旧图：手机拍的、外链、别家目录、空的、带 .. 的都不挪", ["data:image/gif;base64,AA", "https://xhs.example/a.jpg", pub("other/a.jpg"), "", pub("fam123/../other/a.jpg"), pub("fam123/")].map((s) => L.oldPathOf(s, SU, HH).path).every((p) => p === null));
  check("挪旧图：新路径是 <家庭目录>/<随机 id>.<原扩展名>", L.newPathFor("fam123/x.JPG", "fdir", "u1") === "fdir/u1.jpg" && L.newPathFor("fam123/noext", "fdir", "u2") === "fdir/u2.jpg");
  const nr = L.newRecord({ src: pub("fam123/x.jpg"), ai: true, from: "xhs", _ver: "v1", pending: true, t: 1 }, "fdir/u1.jpg", 9);
  check("挪旧图：新记录只有 path、ai / from、t，去掉 src、_ver、pending", JSON.stringify(nr) === JSON.stringify({ path: "fdir/u1.jpg", t: 9, ai: true, from: "xhs" }));
  check("挪旧图：已经有 path 的不动；本家旧图要挪", L.planItem({ data: { path: "fdir/a.jpg", src: pub("fam123/a.jpg") } }, SU, HH).action === "skip" && L.planItem({ data: { src: pub("fam123/a.jpg") } }, SU, HH).action === "move");
  check("挪旧图：退回时写回原记录，不带旧 _ver", JSON.stringify(L.restoreRecord({ src: "s", ai: true, _ver: "v" })) === JSON.stringify({ src: "s", ai: true }));
}
// —— 服务端写库（小管家 #142103 ②、#142105、#142110 ③）：同一份 _shared/write-switch.js ——
const { pushServer, getMarker } = await import(new URL("../supabase/functions/_shared/write-switch.js", import.meta.url).href);
const MISSING = { code: "PGRST202", message: "Could not find the function" };
// fakeSb：have 里列出存在的函数及其返回；没列出的回「函数不存在」；calls 记下调了哪些函数
const fakeSb = (have) => { const calls = []; return { calls, rpc: async (fn, args) => { calls.push(fn); return fn in have ? have[fn](args) : { data: null, error: MISSING }; } }; };
const it1 = [{ id: "photo:单测", data: { path: "x/y.jpg" }, by: "ai", expect: "none" }];
// 测试模式：mp_push_server_test 不存在 → 报错，不调 mp_push、mp_push_server
const sbT = fakeSb({ mp_push: () => ({ data: { ok: true } }), mp_push_server: () => ({ data: { ok: true, skipped: [] } }) });
const wT = await pushServer(sbT, H, it1, { testMode: true });
check("测试模式：mp_push_server_test 不存在就报错，不退回 mp_push / mp_push_server", !!wT.error && sbT.calls.join(",") === "mp_push_server_test", sbT.calls.join(","));
const sbT2 = fakeSb({ mp_push: () => ({ data: { ok: true } }) });
const wT2 = await pushServer(sbT2, H, [{ id: "photojob:单测", data: { failed: true }, by: "ai" }], { testMode: true });
check("测试模式：不带 expect 的写入（photojob）也不退回 mp_push", !!wT2.error && !sbT2.calls.includes("mp_push"), sbT2.calls.join(","));
const sbT3 = fakeSb({ mp_push_server_test: () => ({ data: { ok: true, skipped: ["photo:单测"] } }) });
const wT3 = await pushServer(sbT3, H, it1, { testMode: true });
check("测试模式：有 mp_push_server_test 就用它，skipped 照传", !wT3.error && wT3.skipped[0] === "photo:单测" && sbT3.calls.join(",") === "mp_push_server_test");
let mkErr = ""; try { await getMarker(fakeSb({ mp_photo_marker: () => ({ data: "none" }) }), H, "photo:单测", { testMode: true }); } catch (e) { mkErr = e.message; }
check("测试模式：取标记用 mp_photo_marker_test，不存在就报错（不用正式 mp_photo_marker）", /marker/.test(mkErr), mkErr);
// 正式模式：带 expect 的写入在 mp_push_server 不存在时报错，不退回 mp_push（mp_push 不比对标记）
const sbP = fakeSb({ mp_push: () => ({ data: { ok: true } }) });
const wP = await pushServer(sbP, H, it1, { noFallback: true });
check("正式模式：带 expect 的写入，mp_push_server 不存在就报错，不退回 mp_push", !!wP.error && !sbP.calls.includes("mp_push"), sbP.calls.join(","));
const sbP2 = fakeSb({ mp_push: () => ({ data: { ok: true } }) });
const wP2 = await pushServer(sbP2, H, [{ id: "photo:导入", data: { path: "x/z.jpg" }, by: "import" }]);
check("正式模式：不带 expect 的写入（导入），mp_push_server 不存在时照旧退回 mp_push", !wP2.error && wP2.fallback && sbP2.calls.join(",") === "mp_push_server,mp_push", sbP2.calls.join(","));
// #142110 ③：取标记出错、拿到空值都 throw——mp-ai 就不开始画
const mkCase = async (ret) => { try { await getMarker(fakeSb({ mp_photo_marker: () => ret }), H, "photo:单测"); return "ok"; } catch (e) { return "throw"; } };
check("取标记：出错、空串、null、不是字符串都不放行（mp-ai 不开始画）", (await Promise.all([{ data: null, error: { message: "boom" } }, { data: "" }, { data: null }, { data: 3 }].map(mkCase))).every((x) => x === "throw"));
{
  const src = (await import("node:fs")).readFileSync(new URL("../supabase/functions/mp-ai/index.ts", import.meta.url), "utf8");
  const iMk = src.indexOf("expect = await getMarker("), iFail = src.indexOf('"marker_failed"'), iGen = src.indexOf("await genImage(");
  check("mp-ai：先取标记、取不到回 503 marker_failed，都在开始画之前；正式版 TEST_MODE = false", iMk > 0 && iFail > iMk && iGen > iFail && /const TEST_MODE = false;/.test(src) && !/mp_photo_marker"/.test(src));
}
check("取标记：正常拿到 'none' / 'del:…' / 版本号才放行", (await Promise.all([{ data: "none" }, { data: "del:legacy" }, { data: "2026-12-18T00:00:00.000001Z" }].map(mkCase))).every((x) => x === "ok"));
// —— 原片 / 成片（Vicky #140711 第 11 条）：切换只写 photoview:<菜>，照片记录不动；刷新、换手机都在 ——
await C.evaluate(() => { document.querySelector("#sheet-wrap")?.classList.remove("open"); MPStore.put("photo:红烧带鱼", { path: "f0123456789abcdef01234567/raw-fish.jpg", ai: false, t: Date.now() }); });
await syncBoth(C, M);
const rawRec0 = JSON.stringify((db.get("photo:红烧带鱼") || {}).data);
const openFish = async (p) => {
  await p.click("#nav-menu"); await p.waitForTimeout(150);
  await p.locator("#menu-tabs button", { hasText: "晚饭" }).click();
  await p.locator("#menu-list .menu-row", { hasText: "红烧带鱼" }).first().click(); await p.waitForTimeout(200);
  if (!(await p.locator(".sheet .rec-grid").isVisible())) await p.locator(".sheet .rec-more").click();
  await p.waitForTimeout(100);
};
await openFish(C);
check("原片 / 成片：有照片时「更多」里有「看原片」", await C.locator(".sheet .rec-view", { hasText: "看原片" }).isVisible());
check("原片 / 成片：默认是成片（做法页照片外沿淡出）", await C.evaluate(() => { const i = document.querySelector(".sheet .ing-head img.dish-photo"); if (!i || i.classList.contains("is-raw")) return false; const s = getComputedStyle(i); return /gradient/.test(s.maskImage || s.webkitMaskImage || ""); }));
await C.locator(".sheet .rec-view").click(); await C.waitForTimeout(200);
check("原片 / 成片：点「看原片」后整张原样放，不淡边", await C.evaluate(() => { const i = document.querySelector(".sheet .ing-head img.dish-photo"); if (!i || !i.classList.contains("is-raw")) return false; const s = getComputedStyle(i); return !/gradient/.test(s.maskImage || s.webkitMaskImage || ""); }));
check("原片 / 成片：按钮换成「看成片」", await C.locator(".sheet .rec-view", { hasText: "看成片" }).isVisible());
check("原片 / 成片：切换只写 photoview，照片记录一字没变", (db.get("photoview:红烧带鱼") || { data: {} }).data.view === "raw" && JSON.stringify((db.get("photo:红烧带鱼") || {}).data) === rawRec0);
await syncBoth(C, M);
await C.reload(); await C.waitForTimeout(600);
check("原片 / 成片：刷新后还是原片，原图还在", await C.evaluate(() => { const v = MPStore.get("photoview:红烧带鱼"), p = MPStore.get("photo:红烧带鱼") || {}; return v && v.view === "raw" && p.path === "f0123456789abcdef01234567/raw-fish.jpg"; }));
check("原片 / 成片：另一部手机同步后也看原片", await M.evaluate(() => (MPStore.get("photoview:红烧带鱼") || {}).view === "raw"));
// 走查截图 8、15、17：看原片不改首页、回望的版式（不变成方方正正的大图）
{
  const d0 = await C.evaluate(() => { const t = new Date(); return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); });
  const oldDn = await C.evaluate((d) => { const o = MPStore.get("dinner:" + d); MPStore.put("dinner:" + d, { dishes: ["红烧带鱼", "番茄炒蛋"] }); return o; }, d0);
  await C.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
  await C.click("#nav-today"); await C.waitForTimeout(200);
  await C.locator("#home-root .hm-days button").nth(0).click(); await C.waitForTimeout(400);
  check("原片 / 成片：看原片时首页盘子照旧淡边，不变成方框大图", await C.evaluate(() => { const i = document.querySelector('#home-root .hm-plate img.dish-photo[data-dish="红烧带鱼"]'); if (!i) return false; const s = getComputedStyle(i); return /gradient/.test(s.maskImage || s.webkitMaskImage || ""); }));
  await C.evaluate(([d, o]) => { if (o) MPStore.put("dinner:" + d, o); else MPStore.del("dinner:" + d); }, [d0, oldDn]); await C.waitForTimeout(150);
}
// 有抠好的图（cutPath）：成片用它，原片用原图
await C.evaluate(() => MPStore.put("photo:红烧带鱼", Object.assign({}, MPStore.get("photo:红烧带鱼"), { cutPath: "f0123456789abcdef01234567/cut-fish.png" })));
await openFish(C);
const srcRaw = await C.evaluate(() => document.querySelector(".sheet .ing-head img.dish-photo")?.getAttribute("src") || "");
await C.locator(".sheet .rec-view").click(); await C.waitForTimeout(300);
const srcMade = await C.evaluate(() => document.querySelector(".sheet .ing-head img.dish-photo")?.getAttribute("src") || "");
check("原片 / 成片：有抠好的图时，原片显示原图、成片显示抠好的", /raw-fish\.jpg$/.test(srcRaw) && /cut-fish\.png$/.test(srcMade), srcRaw.slice(-30) + " / " + srcMade.slice(-30));
check("原片 / 成片：切回成片后原图路径还在记录里", await C.evaluate(() => (MPStore.get("photo:红烧带鱼") || {}).path === "f0123456789abcdef01234567/raw-fish.jpg"));
await C.evaluate(() => { document.querySelector("#sheet-wrap")?.classList.remove("open"); MPStore.del("photo:红烧带鱼"); MPStore.del("photoview:红烧带鱼"); });
await syncBoth(C, M);
// —— Vicky #149681：想吃再点一下就取消，刷新后也是取消的 ——
{
  await C.evaluate(() => { document.querySelector("#sheet-wrap")?.classList.remove("open"); MPStore.list("wish:").filter((x) => x.data.person === "chen" && x.data.dish === "红烧带鱼").forEach((x) => MPStore.del(x.id)); });
  await C.click("#nav-menu"); await C.waitForTimeout(200);
  await C.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await C.waitForTimeout(150);
  const wantBtn = () => C.locator("#menu-list .menu-row", { hasText: "红烧带鱼" }).first().locator(".want-btn");
  await wantBtn().click(); await C.waitForTimeout(150);
  await C.locator(".sheet .crave-btn").first().click(); await C.waitForTimeout(250);
  const hasWish = () => C.evaluate(() => MPStore.list("wish:").some((x) => x.data.person === "chen" && x.data.dish === "红烧带鱼"));
  const t1 = await wantBtn().innerText();
  check("想吃：点了以后菜谱里的按钮变成「已想吃 · 取消」", (await hasWish()) && /已想吃/.test(t1), t1);
  await wantBtn().click(); await C.waitForTimeout(250);
  await syncBoth(C, M); await C.reload(); await C.waitForTimeout(700);
  check("想吃：再点一下就取消，刷新后还是取消的", !(await hasWish()), "");
  // 做法页那个按钮也能取消
  await C.click("#nav-menu"); await C.waitForTimeout(200);
  await C.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await C.waitForTimeout(150);
  await C.locator("#menu-list .menu-row", { hasText: "红烧带鱼" }).first().click(); await C.waitForTimeout(250);
  await C.locator(".sheet .sheet-cta", { hasText: "我想吃这道" }).click(); await C.waitForTimeout(150);
  await C.locator(".sheet .crave-btn").first().click(); await C.waitForTimeout(250);
  await C.locator("#menu-list .menu-row", { hasText: "红烧带鱼" }).first().click(); await C.waitForTimeout(250);
  const cta = C.locator(".sheet .sheet-cta", { hasText: "已想吃" });
  check("想吃：做法页上点过的写「已想吃 · 点一下取消」", (await cta.count()) === 1);
  await cta.click(); await C.waitForTimeout(250);
  check("想吃：做法页上再点一下也取消了", !(await hasWish()) && (await C.locator(".sheet .sheet-cta", { hasText: "我想吃这道" }).count()) === 1);
  await C.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
}
// —— Vicky #149683、#149691：加菜能选早饭 / 晚饭；已有的菜能改成另一餐，原来那餐不再出现，买菜清单跟着对 ——
{
  await M.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
  await M.click("#nav-menu"); await M.waitForTimeout(200);
  await M.locator("#menu-tabs button", { hasText: "早饭" }).click(); await M.waitForTimeout(150);
  await M.click("#menu-plus"); await M.waitForTimeout(100);
  await M.click("#menu-add-btn"); await M.waitForTimeout(200);
  check("加菜：在早饭那栏点「＋」，默认选的是早饭", /早饭/.test(await M.locator(".sheet .meal-pick button.on").innerText()));
  // 菜名里别带「早饭」「明天」这类字：会被当成一句话交给语音助手理解
  await M.fill('.sheet input[aria-label="新菜的名字"]', "测试芝麻饼");
  await M.locator(".sheet .sheet-cta", { hasText: "下一步" }).click(); await M.waitForTimeout(150);
  await M.locator(".sheet button", { hasText: "对，就这样" }).first().click(); await M.waitForTimeout(250);
  check("加菜：选早饭加的菜，进的是早饭菜谱", await M.evaluate(() => (MPStore.get("dish:测试芝麻饼") || {}).meal === "breakfast"), await M.evaluate(() => JSON.stringify(MPStore.get("dish:测试芝麻饼"))));
  // 已有的晚饭菜改成早饭：明天晚饭里排了它，改完明天晚饭不再有、买菜清单也不再算它的料
  const d1 = await M.evaluate(() => { const t = new Date(); t.setDate(t.getDate() + 1); return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); });
  await M.evaluate((d) => {
    MPStore.put("dish:改餐测试菜", { name: "改餐测试菜", meal: "dinner", cat: "egg", ings: ["改餐专用料 2 个"], steps: ["炒"], order: 1 });
    const o = MPStore.get("dinner:" + d); MPStore.put("dinner:" + d, { dishes: ((o && o.dishes) || []).filter((n) => n !== "改餐测试菜").concat(["改餐测试菜"]) });
  }, d1);
  await M.waitForTimeout(200);
  await M.click("#nav-buy"); await M.waitForTimeout(200);
  if (!(await M.locator("#buy-list").isVisible())) await M.click("#buy-toggle");
  const before = /改餐专用料/.test(await M.locator("#buy-list").innerText());
  await M.click("#nav-menu"); await M.waitForTimeout(200);
  await M.locator("#menu-tabs button", { hasText: "晚饭" }).click(); await M.waitForTimeout(150);
  await M.locator("#menu-list .menu-row", { hasText: "改餐测试菜" }).first().click(); await M.waitForTimeout(250);
  if (!(await M.locator(".sheet .rec-grid").isVisible())) await M.locator(".sheet .rec-more").click();
  await M.locator(".sheet .mini-btn", { hasText: "改早晚饭" }).click(); await M.waitForTimeout(200);
  await M.locator(".sheet .meal-pick button", { hasText: "早饭" }).click();
  await M.locator(".sheet .sheet-cta", { hasText: "存好" }).click(); await M.waitForTimeout(300);
  const after = await M.evaluate((d) => ({ meal: (MPStore.get("dish:改餐测试菜") || {}).meal, inDinner: ((MPStore.get("dinner:" + d) || {}).dishes || []).includes("改餐测试菜") }), d1);
  check("改餐：晚饭菜改成早饭，菜谱里换到早饭那栏，明天晚饭里不再有它", after.meal === "breakfast" && !after.inDinner, JSON.stringify(after));
  await M.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
  await M.click("#nav-buy"); await M.waitForTimeout(200);
  if (!(await M.locator("#buy-list").isVisible())) await M.click("#buy-toggle").catch(() => {});
  check("改餐：买菜清单跟着变（改之前有它的料，改之后没有）", before && !/改餐专用料/.test(await M.locator("#buy-list").innerText().catch(() => "")));
  await M.evaluate(() => { MPStore.del("dish:改餐测试菜"); MPStore.del("dish:测试芝麻饼"); });
}
// —— Vicky #149685：选早饭的单子长了，「就这些」一直浮在底部看得见 ——
{
  await C.click("#nav-today"); await C.waitForTimeout(200);
  await C.locator("#home-root .hm-days button").nth(2).click(); await C.waitForTimeout(200);
  await C.locator('#home-root .hm-mb[data-act="bf"]').click(); await C.waitForTimeout(300);
  await C.locator(".sheet .pick-card").first().click(); await C.waitForTimeout(150);
  const pos = await C.evaluate(() => { const s = document.querySelector(".sheet"), b = document.querySelector(".sheet .bf-save"); s.scrollTop = 0; const r = b.getBoundingClientRect(), sr = s.getBoundingClientRect(); return { long: s.scrollHeight > s.clientHeight + 40, top: Math.round(r.top), bottom: Math.round(r.bottom), sheetBottom: Math.round(sr.bottom), vh: innerHeight }; });
  check("选早饭：单子长的时候，没滚到底「就这些」也在屏幕里", pos.long && pos.top >= 0 && pos.bottom <= Math.min(pos.vh, pos.sheetBottom) + 1, JSON.stringify(pos));
  await C.screenshot({ path: `${SHOTS}/31-bf-sticky.png` });
  await C.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
}
// —— Vicky #149715 ②：家人头像那一排不能被底栏压住；首页滚到底，最后一块也在底栏上面 ——
{
  const measure = (p) => p.evaluate(() => {
    const nav = document.querySelector(".bottom-nav.nv2 .nv-pill") || document.querySelector(".bottom-nav");
    const navTop = nav.getBoundingClientRect().top;
    const sc = document.querySelector("#view-home .screen-scroll");
    const out = {};
    // 谁来吃那排头像滚到正好露出来的位置时，整排都在底栏上面
    const avs = document.querySelector("#home-root .hm-din .hm-avs");
    if (avs) { avs.scrollIntoView({ block: "end" }); out.avBottom = Math.round(avs.getBoundingClientRect().bottom); }
    sc.scrollTop = sc.scrollHeight;
    const kids = [...document.querySelectorAll("#home-root .hm-p > *")].filter((e) => e.offsetParent);
    out.lastBottom = Math.round(kids[kids.length - 1].getBoundingClientRect().bottom);
    out.navTop = Math.round(navTop);
    return out;
  });
  for (const [nm, p] of [["妈妈", M], ["小陈", C]]) {
    await p.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
    await p.click("#nav-today"); await p.waitForTimeout(250);
    // 找一天有「谁来吃」的（过去的日子没有这一块）
    for (let k = 0; k < 7 && !(await p.locator("#home-root .hm-din .hm-avs").count()); k++) { await p.locator("#home-root .hm-days button").nth(k).click(); await p.waitForTimeout(200); }
    const m = await measure(p);
    check(`头像不被底栏挡（${nm}）：谁来吃那排滚出来时整排在底栏上面，滚到底最后一块也在底栏上面`, m.avBottom <= m.navTop - 4 && m.lastBottom <= m.navTop - 4, JSON.stringify(m));
  }
}
// —— Vicky #149709、#149715：改前改后截图（改前用注入旧样式的办法重现，同一页同一份数据）——
{
  const d0 = await M.evaluate(() => { const t = new Date(); return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); });
  const saved = await M.evaluate((d) => {
    const o = { dn: MPStore.get("dinner:" + d), home: MPStore.get("home:" + d + ":chen") };
    MPStore.put("dish:海鲜葱饼测试", { name: "海鲜葱饼测试", meal: "dinner", cat: "egg", ings: ["面粉"], steps: ["煎"], order: 1 });
    MPStore.put("photo:海鲜葱饼测试", { src: location.origin + "/photos/samples/xhs-cover.svg", from: "xhs", t: Date.now() });
    MPStore.put("dinner:" + d, { dishes: ["海鲜葱饼测试"] });
    MPStore.put("home:" + d + ":chen", { bf: false, dn: false, v: true });
    MPStore.put("wish:葱饼测试", { person: "vicky", dish: "葱饼备注测试", level: 3, note: "早餐吃", t: 1 });
    return o;
  }, d0);
  await M.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
  await M.click("#nav-today"); await M.waitForTimeout(150);
  await M.locator("#home-root .hm-days button").nth(0).click(); await M.waitForTimeout(600);
  // ① 小红书封面：改前（整张方图淡四角）→ 改后（圆盘框、取中间）
  const OLD_XHS = '#view-home .hm-plate:has(img.hm-pl.xhs){aspect-ratio:auto!important;border-radius:0!important;overflow:visible!important;box-shadow:none!important;background:none!important}#view-home .hm-plate img.hm-pl.xhs{transform:none!important;height:auto!important;aspect-ratio:auto!important;object-fit:contain!important;-webkit-mask-image:radial-gradient(closest-side,#000 62%,transparent 100%)!important;mask-image:radial-gradient(closest-side,#000 62%,transparent 100%)!important}';
  const st1 = await M.addStyleTag({ content: OLD_XHS });
  await M.screenshot({ path: `${SHOTS}/32a-xhs-before.png` });
  await st1.evaluate((n) => n.remove());
  await M.waitForTimeout(150);
  await M.screenshot({ path: `${SHOTS}/32b-xhs-after.png` });
  check("小红书封面：首页里放进圆盘框（圆形、取中间、不是整张方图）", await M.evaluate(() => { const i = document.querySelector('#home-root .hm-plate img.hm-pl.xhs'); if (!i) return false; const b = i.closest(".hm-plate"), s = getComputedStyle(b); return s.borderRadius === "50%" && s.overflow === "hidden" && getComputedStyle(i).objectFit === "cover"; }));
  // 谁来吃：改前（不在家的头像变黑白、名字划掉）→ 改后（原色、名字下面写「不在家」）
  await M.evaluate(() => document.querySelector("#home-root .hm-din")?.scrollIntoView({ block: "center" }));
  const st2 = await M.addStyleTag({ content: ".hm-av.off .avatar{filter:grayscale(1);opacity:.4}.hm-av.off small{text-decoration:line-through}.hm-av small .hm-off{display:none!important}" });
  await M.screenshot({ path: `${SHOTS}/33a-away-before.png` });
  await st2.evaluate((n) => n.remove());
  await M.waitForTimeout(100);
  await M.screenshot({ path: `${SHOTS}/33b-away-after.png` });
  const away = await M.evaluate(() => { const a = [...document.querySelectorAll("#home-root .hm-av.off")]; return a.map((x) => ({ f: getComputedStyle(x.querySelector(".avatar")).filter, td: getComputedStyle(x.querySelector("small")).textDecorationLine, t: x.innerText.replace(/\n/g, " ") })); });
  check("不在家：头像原色、名字不划线，名字下面写「不在家」", away.length >= 1 && away.every((a) => a.f === "none" && a.td === "none" && /不在家/.test(a.t)), JSON.stringify(away));
  // 心愿：备注单独一行，菜名旁边写一次「晚饭」
  await M.evaluate(() => document.querySelector("#home-root .hm-wi")?.scrollIntoView({ block: "center" }));
  await M.waitForTimeout(100);
  const wl = await M.evaluate(() => { const r = [...document.querySelectorAll("#home-root .hm-w")].find((x) => /葱饼备注测试/.test(x.innerText)); return r ? r.innerText.replace(/\n/g, " | ") : ""; });
  await M.screenshot({ path: `${SHOTS}/34-wish-note.png` });
  check("心愿：「Vicky 超想吃」后面不再接备注，备注单独写「备注：早餐吃」，菜名旁边写一次「晚饭」", /Vicky 超想吃 \|/.test(wl) && !/超想吃，/.test(wl) && /备注：早餐吃/.test(wl) && (wl.match(/晚饭/g) || []).length === 1, wl);
  await M.evaluate(([d, o]) => {
    MPStore.del("dish:海鲜葱饼测试"); MPStore.del("photo:海鲜葱饼测试"); MPStore.del("wish:葱饼测试");
    if (o.dn) MPStore.put("dinner:" + d, o.dn); else MPStore.del("dinner:" + d);
    if (o.home) MPStore.put("home:" + d + ":chen", o.home); else MPStore.del("home:" + d + ":chen");
  }, [d0, saved]);
}
// —— Vicky #150396：盘子像盘子、回望能加照片、近况能看更多（改前用注入旧样式 / 藏掉新按钮重现）——
{
  const d0 = await M.evaluate(() => { const t = new Date(); return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); });
  const old = await M.evaluate((d) => { const o = MPStore.get("dinner:" + d); MPStore.del("photo:红烧带鱼"); MPStore.put("dinner:" + d, { dishes: ["盘子测试菜", "红烧带鱼"] }); for (let i = 0; i < 12; i++) MPStore.put("log:" + (Date.now() + i) + "-feed" + i, { t: Date.now() - i * 60000, who: "chen", text: "近况测试第 " + (i + 1) + " 条" }); return o; }, d0);
  await M.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
  await M.click("#nav-today"); await M.waitForTimeout(150);
  await M.locator("#home-root .hm-days button").nth(0).click(); await M.waitForTimeout(500);
  // ① 盘子
  const OLD_PLATE = ".hm-plate .dish-tile.hm-pl{background:radial-gradient(circle at 38% 32%,#fffdf7,#f3ead8 70%,#ddd0b8)!important;color:#b99f78!important;box-shadow:0 2px 3px #5a3a1a40,7px 13px 20px #5a3a1a4d!important}";
  const s1 = await M.addStyleTag({ content: OLD_PLATE });
  await M.screenshot({ path: `${SHOTS}/35a-plate-before.png` });
  await s1.evaluate((n) => n.remove()); await M.waitForTimeout(100);
  await M.screenshot({ path: `${SHOTS}/35b-plate-after.png` });
  check("盘子：没照片的菜画成一只盘子（盘沿 + 盘心，有颜色），不是白圈", await M.evaluate(() => { const t = document.querySelector("#home-root .hm-plate .dish-tile.hm-pl"); if (!t) return false; const s = getComputedStyle(t); return (s.backgroundImage.match(/rgb/g) || []).length >= 6 && /inset/.test(s.boxShadow); }));
  // ③ 近况看更多
  await M.evaluate(() => document.querySelector("#home-root .hm-feed")?.scrollIntoView({ block: "end" })); await M.waitForTimeout(100);
  const n5 = await M.locator("#home-root .history-box .act-item").count();
  const s3 = await M.addStyleTag({ content: "#view-home .hm-feed-more{display:none!important}" });
  await M.screenshot({ path: `${SHOTS}/36a-feed-before.png` });
  await s3.evaluate((n) => n.remove()); await M.waitForTimeout(100);
  await M.screenshot({ path: `${SHOTS}/36b-feed-after.png` });
  await M.locator("#home-root .hm-feed-more").click(); await M.waitForTimeout(200);
  const n20 = await M.locator("#home-root .history-box .act-item").count();
  check("近况：先 5 条，点「看更多」多出来", n5 === 5 && n20 > 5, n5 + " → " + n20);
  // ② 回望加照片
  await M.click("#nav-album"); await M.waitForTimeout(300);
  const dayPage = await M.evaluate(() => { const m = window.__mpAlbumDayAt ? window.__mpAlbumDayAt() : null; return m; });
  // 翻到今天那一页
  for (let k = 0; k < 12; k++) {
    if ((await M.locator(`#album-tools [data-alday="${d0}"]`).count()) === 1) break;
    await M.locator("#album-root .nxp").click(); await M.waitForTimeout(150);
  }
  const s2 = await M.addStyleTag({ content: "#view-album .al-tools{display:none!important}" });
  await M.screenshot({ path: `${SHOTS}/37a-album-before.png` });
  await s2.evaluate((n) => n.remove()); await M.waitForTimeout(100);
  await M.screenshot({ path: `${SHOTS}/37b-album-after.png` });
  // Vicky #154383：每天一张当天的照片——右上角一个「加这天的照片」，不按菜分
  const phBtn = M.locator("#album-tools .al-ph");
  check("回望：翻到那一天，右上角一个「加这天的照片」", (await phBtn.count()) === 1 && /加这天的照片/.test(await phBtn.textContent()), await M.evaluate(() => (document.querySelector("#album-tools") || {}).outerHTML || "无"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==", "base64");
  const [fc] = await Promise.all([M.waitForEvent("filechooser"), phBtn.click()]);
  await fc.setFiles({ name: "fish.png", mimeType: "image/png", buffer: png }); await M.waitForTimeout(600);
  const rec = await M.evaluate((d) => (MPStore.get("dayphoto:" + d) || {}).src || "", d0);
  check("回望：选了照片存成这一天的照片（压成 jpg），那页马上换上", /^data:image\/jpeg/.test(rec) && await M.evaluate(() => [...document.querySelectorAll("#album-root img.al-pl.dayph")].some((i) => /^data:image\/jpeg/.test(i.getAttribute("src") || ""))) && /换这天的照片/.test(await M.locator("#album-tools").textContent()), rec.slice(0, 30) + " | " + await M.evaluate(() => [...document.querySelectorAll("#album-root img.al-pl")].map((i) => (i.getAttribute("src") || "").slice(0, 16)).join(",")) + " | " + await M.locator("#album-tools").innerText());
  check("回望：这天的照片不改菜本身的照片（菜谱、首页里的红烧带鱼不变）", await M.evaluate(() => !MPStore.get("photo:红烧带鱼") && !MPStore.get("photo:盘子测试菜")));
  await M.evaluate(([d, o]) => { MPStore.del("dayphoto:" + d); MPStore.del("photo:红烧带鱼"); MPStore.list("log:").filter((x) => /-feed\d+$/.test(x.id)).forEach((x) => MPStore.del(x.id)); if (o) MPStore.put("dinner:" + d, o); else MPStore.del("dinner:" + d); }, [d0, old]);
  await M.click("#nav-today"); await M.waitForTimeout(150);
}
// 走查顺手改的两处：买菜提示不再说「橙色按钮」（按钮早就不是橙色了）；「我的」页标题不带白色底条
check("走查：买菜页提示写「去 Weee 买」，不再说橙色按钮", await M.evaluate(() => !/橙色按钮/.test(document.body.textContent) && /每样下面点「去 Weee 买」/.test(document.body.textContent)));
check("走查：「我的」页「通知」标题没有白色底条", await M.evaluate(() => { const t = [...document.querySelectorAll("#view-profile .sec.card-sec > .sec-title")]; return t.length > 0 && t.every((x) => { const b = getComputedStyle(x).backgroundColor; return b === "rgba(0, 0, 0, 0)" || b === "transparent"; }); }));
// 全 app 不用 emoji（小管家 #149659）：两部手机把每一页都切一遍，整页文字（含收起的）里不能有 emoji；✓ ✕ › 这类文字符号不算
{
  const EMO = "[\\u{1F000}-\\u{1FAFF}\\u{2300}-\\u{23FF}\\u{2600}-\\u{2712}\\u{2714}\\u{2716}-\\u{27BF}\\u{2B00}-\\u{2BFF}\\u{FE0F}]";
  const found = [];
  for (const p of [M, C]) {
    await p.evaluate(() => document.querySelector("#sheet-wrap")?.classList.remove("open"));
    for (const nav of ["#nav-today", "#nav-album", "#nav-menu", "#nav-buy"]) {
      await p.click(nav); await p.waitForTimeout(200);
      const hits = await p.evaluate((re) => (document.body.textContent.match(new RegExp(re, "gu")) || []), EMO);
      if (hits.length) found.push(nav + "：" + [...new Set(hits)].join(""));
    }
  }
  check("全 app 没有 emoji：首页、回望、菜谱、买菜两部手机都查过", found.length === 0, found.join(" | "));
}
check("妈妈手机没有脚本报错", mom.errors.length === 0, mom.errors.join(" | "));
// 「生成期间手动加图」那条故意让服务端回 409 stale，浏览器会记一条加载失败，这一条不算脚本报错（只排除一条）
const chenErrs = chen.errors.slice(); const i409 = chenErrs.findIndex((e) => /409 \(Conflict\)/.test(e)); if (i409 !== -1) chenErrs.splice(i409, 1);
check("小陈手机没有脚本报错", chenErrs.length === 0, chenErrs.join(" | "));

await browser.close();
server.close();
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
process.exit(bad.length ? 1 : 0);
