// 挪旧图、改记录（PHOTOS-PRIVATE.md 第 3 步，小管家 #149612）。只写好放在分支上，由有权限的会话按 README 执行。
//
// 做什么：对每个家庭，把 photo:* 记录里指向 mp-photos/<家庭密钥>/… 的旧公开图，
//   1. 在桶里 copy 到 mp-photos/<家庭目录>/<随机 id>.<原扩展名>（家庭目录跟 mp-ai 同一套：mp_secrets 'photodir:<密钥>'，没有就建）；
//   2. 核对新文件在、大小跟原文件一样；
//   3. 用 mp_push_server 把记录改成 { path, ai / from 原样, t }，去掉 src。带 expect（写之前取的照片标记），
//      期间有人换过图就不写，算「被改过，跳过」。
// 不做什么：不删旧文件（第 8 步，要 Vicky 再点头）；不动 mp-tts；不动手机拍的（data: 开头）和外面的链接。
//
// 用法（Node 18+，在仓库根目录）：
//   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node supabase/scripts/migrate-photos.mjs [选项]
//   默认只看不动（演练），打印每家要挪几条。
//   --only-test        只处理测试家庭（mp_secrets 'shoptest-household'）。先用它试。
//   --seed-test        只在测试家庭：放一张旧路径的样图和一条 photo:迁移测试 记录，好有东西可挪（要同时带 --only-test --apply）
//   --apply            真的执行
//   --log <文件>       --apply 时必填：记下每条的原记录和新路径，退回用。文件里有家庭密钥，只放本机，不进仓库、不发房间
//   --rollback <文件>  按日志把记录写回原来的 src（要同时带 --apply）。只退「现在的 path 还是脚本写的那个」的记录
// 输出只有「家庭1、家庭2…」的编号和条数，不打印密钥、路径。
import fs from "fs";
import crypto from "crypto";
import { planItem, newPathFor, newRecord, restoreRecord } from "./migrate-photos-lib.mjs";

const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const opt = (k) => { const i = args.indexOf(k); return i !== -1 ? args[i + 1] : null; };
const URL_ = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const APPLY = flag("--apply"), ONLY_TEST = flag("--only-test"), SEED = flag("--seed-test");
const LOG = opt("--log"), ROLLBACK = opt("--rollback");
if (!URL_ || !KEY) { console.error("缺 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY"); process.exit(2); }
if (APPLY && !ROLLBACK && !LOG) { console.error("--apply 要带 --log <本机文件>，退回要用"); process.exit(2); }
if (SEED && !(ONLY_TEST && APPLY)) { console.error("--seed-test 只能跟 --only-test --apply 一起用"); process.exit(2); }

const H = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };
async function req(method, path, body, extra) {
  const r = await fetch(URL_ + path, { method, headers: Object.assign({}, H, extra || {}), body: body === undefined ? undefined : (typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)) });
  const t = await r.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = t; }
  // 报错只带接口名（前三段），不带后面的桶路径——路径里有家庭密钥
  if (!r.ok) throw new Error(method + " " + path.split("?")[0].split("/").slice(0, 4).join("/") + " → " + r.status + " " + (j && j.message || j && j.error || "").toString().slice(0, 120));
  return j;
}
const rest = (q) => req("GET", "/rest/v1/" + q);
const rpc = (fn, a) => req("POST", "/rest/v1/rpc/" + fn, a);
const enc = encodeURIComponent;

async function secret(k) { const r = await rest("mp_secrets?select=v&k=eq." + enc(k)); return r && r[0] ? r[0].v : null; }
// 跟 mp-ai 的 famDir 一样：有就用，没有就建一个随机 id（两边同时建，以先写进去的为准）
async function famDir(h) {
  const k = "photodir:" + h;
  const v = await secret(k);
  if (v) return String(v);
  if (!APPLY) return null; // 演练不建
  const id = "f" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  await req("POST", "/rest/v1/mp_secrets?on_conflict=k", [{ k, v: id }], { Prefer: "resolution=ignore-duplicates,return=minimal" });
  return String((await secret(k)) || id);
}
// 桶里某个目录下的文件（名字 → 大小）
async function listDir(prefix) {
  const out = new Map();
  for (let off = 0; ; off += 1000) {
    const r = await req("POST", "/storage/v1/object/list/mp-photos", { prefix, limit: 1000, offset: off, sortBy: { column: "name", order: "asc" } });
    (r || []).forEach((f) => { if (f && f.name && f.metadata) out.set(f.name, Number(f.metadata.size || 0)); });
    if (!r || r.length < 1000) break;
  }
  return out;
}
async function photoItems(h) {
  return (await rest("mp_items?select=id,data&deleted=is.false&household=eq." + enc(h) + "&id=like." + enc("photo:*"))) || [];
}

async function seedTest(h) {
  // 一张 1×1 的 gif，放在旧路径（带测试家庭密钥），记录照旧函数的样子写 src
  const gif = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64"));
  const p = h + "/migrate-test-" + Date.now() + ".gif";
  await req("POST", "/storage/v1/object/mp-photos/" + p.split("/").map(enc).join("/"), gif, { "Content-Type": "image/gif", "x-upsert": "true" });
  const src = URL_ + "/storage/v1/object/public/mp-photos/" + p.split("/").map(enc).join("/");
  await rpc("mp_push_server", { h, items: [{ id: "photo:迁移测试", data: { src, ai: true, t: Date.now() }, by: "migrate-seed" }] });
  console.log("测试家庭：放了一张旧路径样图和 photo:迁移测试");
}

async function households() {
  if (ONLY_TEST) {
    const t = await secret("shoptest-household");
    if (!t) throw new Error("mp_secrets 里没有 shoptest-household");
    return [t];
  }
  return ((await rest("mp_households?select=id")) || []).map((x) => x.id).sort();
}

async function migrate() {
  const hs = await households();
  const log = [];
  const total = { move: 0, done: 0, skippedChanged: 0, failed: 0 };
  for (let i = 0; i < hs.length; i++) {
    const h = hs[i], label = ONLY_TEST ? "测试家庭" : "家庭" + (i + 1);
    if (SEED && i === 0) await seedTest(h);
    const items = await photoItems(h);
    const plans = items.map((it) => ({ it, p: planItem(it, URL_, h) }));
    const why = {}; plans.forEach(({ p }) => { if (p.action === "skip") why[p.why] = (why[p.why] || 0) + 1; });
    const moves = plans.filter(({ p }) => p.action === "move");
    total.move += moves.length;
    console.log(`${label}：照片记录 ${items.length} 条，要挪 ${moves.length}；不动的：已有 path ${why["has-path"] || 0}、手机拍的 ${why.inline || 0}、外链 ${why.external || 0}、没图 ${why.empty || 0}、不在本家目录 ${(why.other || 0) + (why.bad || 0)}`);
    if (!APPLY || !moves.length) continue;
    const dir = await famDir(h);
    const srcSizes = await listDir(h);
    let done = 0, changed = 0, failed = 0;
    for (const { it, p } of moves) {
      try {
        const name = p.oldPath.slice(h.length + 1);
        if (!srcSizes.has(name)) throw new Error("旧文件不在桶里");
        const dest = newPathFor(p.oldPath, dir, crypto.randomUUID());
        const expect = await rpc("mp_photo_marker", { h, item_id: it.id });
        if (typeof expect !== "string" || !expect) throw new Error("取不到标记");
        await req("POST", "/storage/v1/object/copy", { bucketId: "mp-photos", sourceKey: p.oldPath, destinationKey: dest });
        const destSizes = await listDir(dir);
        const destName = dest.slice(dir.length + 1);
        if (!destSizes.has(destName) || destSizes.get(destName) !== srcSizes.get(name)) throw new Error("新文件没核对上");
        const w = await rpc("mp_push_server", { h, items: [{ id: it.id, data: newRecord(it.data, dest, Date.now()), by: "migrate", expect }] });
        if (w && Array.isArray(w.skipped) && w.skipped.includes(it.id)) { changed++; continue; } // 期间被人换过图：不写，新文件留着（第 8 步前核对）
        log.push({ h, id: it.id, oldData: it.data, newPath: dest });
        fs.writeFileSync(LOG, JSON.stringify(log, null, 1), { mode: 0o600 }); // 每条写完就落盘，中途断了也能退
        done++;
      } catch (e) { failed++; console.log(`  ${label} 一条没挪成：${String(e.message || e).slice(0, 160)}`); }
    }
    total.done += done; total.skippedChanged += changed; total.failed += failed;
    console.log(`  ${label}：挪好 ${done}，期间被改过跳过 ${changed}，失败 ${failed}`);
  }
  console.log(`${APPLY ? "执行" : "演练（没动任何东西）"}：共要挪 ${total.move}` + (APPLY ? `，挪好 ${total.done}，跳过 ${total.skippedChanged}，失败 ${total.failed}` : ""));
  if (APPLY && total.failed) process.exitCode = 1;
}

async function rollback() {
  const log = JSON.parse(fs.readFileSync(ROLLBACK, "utf8"));
  let back = 0, skip = 0, failed = 0;
  for (const e of log) {
    try {
      const cur = (await rest("mp_items?select=data,deleted&household=eq." + enc(e.h) + "&id=eq." + enc(e.id)))[0];
      if (!cur || cur.deleted || !cur.data || cur.data.path !== e.newPath) { skip++; continue; } // 之后又被换过，不动
      if (!APPLY) { back++; continue; }
      const expect = await rpc("mp_photo_marker", { h: e.h, item_id: e.id });
      const w = await rpc("mp_push_server", { h: e.h, items: [{ id: e.id, data: restoreRecord(e.oldData), by: "migrate-rollback", expect }] });
      if (w && Array.isArray(w.skipped) && w.skipped.includes(e.id)) skip++; else back++;
    } catch (err) { failed++; console.log("  一条没退成：" + String(err.message || err).slice(0, 160)); }
  }
  console.log(`${APPLY ? "退回" : "退回演练"}：${APPLY ? "退好" : "可以退"} ${back}，之后被改过不动 ${skip}，失败 ${failed}`);
}

(ROLLBACK ? rollback() : migrate()).catch((e) => { console.error("出错：" + String(e.message || e).slice(0, 200)); process.exit(1); });
