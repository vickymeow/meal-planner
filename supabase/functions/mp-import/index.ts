// 贴小红书链接加菜（Supabase Edge Function）
// 家里人在菜谱页贴一条小红书分享链接（视频或图文）：
//   1. 打开这条笔记，拿标题、正文、封面、视频地址
//   2. 视频交给 Qwen 视频理解模型看（画面 + 口播），图文笔记把图和正文一起给它看
//   3. 整理成一道菜：菜名、早饭还是晚饭、配料（带份量）、做法；不是菜谱就说读不到，不瞎编
//   4. 封面存进 mp-photos，当这道菜的照片
// 只接受带正确家庭密钥（h）的请求。部署：verify_jwt 关掉（密钥自己验）。
// 读好了直接写进家里的同步库（菜谱里加这道菜 + 照片 + 一条记录），手机中途切走、关掉 App 也不会丢。
// 菜谱里已经有同名的菜：不动原来的，返回 same: true，让家里人自己决定要不要换成这条的做法。
// 调试：带 debug: true 会把抓到的原始信息一起返回（不含 key），而且不写进同步库。
import { createClient } from "npm:@supabase/supabase-js@2";
import { writeGate, pushServer } from "../_shared/write-switch.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim().replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "");

// ---- key 和地址：跟 mp-ai 一样，Token Plan 优先，按量付费的在后 ----
const SG_TP = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
const BJ_TP = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const INTL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
const KEYS = [{ src: "QWEN_API_KEY", key: env("QWEN_API_KEY") }, { src: "DASHSCOPE_API_KEY", key: env("DASHSCOPE_API_KEY") }]
  .filter((k, i, a) => k.key && a.findIndex((x) => x.key === k.key) === i)
  .sort((a, b) => Number(b.key.startsWith("sk-sp-")) - Number(a.key.startsWith("sk-sp-")));
const basesFor = (key: string) => key.startsWith("sk-sp-") ? [SG_TP, BJ_TP, INTL] : [INTL, SG_TP];
// 看视频 / 看图的模型（套餐里没有的自动跳过）
const VL_MODELS = [env("QWEN_VL_MODEL"), "qwen3-vl-plus", "qwen3.6-plus", "qwen-vl-max", "qwen3-vl-flash", "qwen-vl-plus"]
  .filter((x, i, a) => x && a.indexOf(x) === i);
const TEXT_MODELS = ["qwen3.7-plus", "qwen3.6-plus", "qwen-plus", "qwen3.8-flash", "qwen-flash"];
let goodVl: { key: string; base: string; model: string } | null = null;

class HttpErr extends Error { constructor(public status: number, msg: string) { super(msg); } }

async function chatOnce(key: string, base: string, model: string, messages: unknown[], timeoutMs: number) {
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, enable_thinking: false, temperature: 0.2, response_format: { type: "json_object" }, messages }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((e) => new Response(String((e as Error).message || e), { status: 599 }));
  const txt = await r.text();
  if (!r.ok) throw new HttpErr(r.status, `${model}@${new URL(base).host}: ${r.status} ${txt.slice(0, 240)}`);
  return String(JSON.parse(txt)?.choices?.[0]?.message?.content || "");
}
// 依次试 key → 地址 → 模型。返回 { out, model }，或者全部失败时抛出最后的错
async function ask(messages: unknown[], models: string[], deadline: number, errs: string[]) {
  const combos: { key: string; base: string; model: string }[] = [];
  if (goodVl && models.includes(goodVl.model)) combos.push(goodVl);
  for (const k of KEYS) for (const base of basesFor(k.key)) for (const m of models) combos.push({ key: k.key, base, model: m });
  const badBase = new Set<string>();
  for (const c of combos) {
    const bk = c.key + "@" + c.base;
    if (badBase.has(bk)) continue;
    const left = deadline - Date.now();
    if (left < 8000) break;
    try {
      const out = await chatOnce(c.key, c.base, c.model, messages, Math.min(left - 3000, 100000));
      return { out, model: c.model, c };
    } catch (e) {
      const st = (e as HttpErr).status;
      errs.push((e as Error).message.slice(0, 200));
      if (st === 401 || st === 403) badBase.add(bk);
      // 400 多半是「这个模型看不了这个视频」：换下一个模型；超时（599）也换
    }
  }
  throw new HttpErr(502, errs.slice(-3).join(" | "));
}

// ---- 抓小红书笔记 ----
const UA_M = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const UA_D = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function pickUrl(text: string) {
  const m = String(text || "").match(/https?:\/\/[^\s，。！!"'<>）)】]+/);
  return m ? m[0] : "";
}
function isXhs(u: string) {
  try { const h = new URL(u).hostname; return /(^|\.)(xiaohongshu|rednote|xhscdn)\.com$|(^|\.)xhslink\.(com|cn)$/.test(h); } catch { return false; }
}
function meta(html: string, prop: string) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, "i");
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, "i");
  const m = html.match(re) || html.match(re2);
  return m ? decodeEnt(m[1]) : "";
}
function decodeEnt(s: string) {
  return s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, x) => String.fromCodePoint(parseInt(x, 16))).replace(/&#(\d+);/g, (_, x) => String.fromCodePoint(+x));
}
function initialState(html: string): any {
  const i = html.indexOf("window.__INITIAL_STATE__");
  if (i < 0) return null;
  const s = html.indexOf("=", i) + 1;
  const e = html.indexOf("</script>", s);
  let raw = html.slice(s, e).trim().replace(/;\s*$/, "");
  raw = raw.replace(/:\s*undefined\b/g, ":null").replace(/\[\s*undefined\b/g, "[null").replace(/,\s*undefined\b/g, ",null");
  try { return JSON.parse(raw); } catch { return null; }
}
// 在一大坨数据里找「笔记本体」：有 noteId 或 title/desc，还有 type（video / normal）
function findNote(o: any, depth = 0): any {
  if (!o || typeof o !== "object" || depth > 9) return null;
  if (!Array.isArray(o) && (typeof o.desc === "string" || typeof o.title === "string") && (o.type === "video" || o.type === "normal" || o.imageList || o.video)) return o;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (v && typeof v === "object") { const f = findNote(v, depth + 1); if (f) return f; }
  }
  return null;
}
function fixUrl(u: any) {
  u = String(u || "");
  if (!u) return "";
  if (u.startsWith("//")) u = "https:" + u;
  return u.replace(/^http:\/\//, "https://");
}
function videoOf(n: any, html: string) {
  const v = n?.video || {};
  const streams = v?.media?.stream || {};
  for (const codec of ["h264", "h265", "av1", "h266"]) {
    const arr = streams[codec];
    if (Array.isArray(arr)) {
      // 选最小的那路（模型看得快，也不容易超时）
      const sorted = arr.filter((x: any) => x && (x.masterUrl || x.backupUrls?.length)).sort((a: any, b: any) => (a.size || a.videoBitrate || 0) - (b.size || b.videoBitrate || 0));
      for (const x of sorted) { const u = fixUrl(x.masterUrl || x.backupUrls?.[0]); if (u) return { url: u, dur: Number(x.duration || v?.capa?.duration || 0) }; }
    }
  }
  const key = v?.consumer?.originVideoKey;
  if (key) return { url: "https://sns-video-bd.xhscdn.com/" + key, dur: Number(v?.capa?.duration || 0) };
  const og = meta(html, "og:video");
  if (og) return { url: fixUrl(og), dur: 0 };
  return null;
}
function imagesOf(n: any, html: string) {
  const out: string[] = [];
  for (const im of n?.imageList || n?.images_list || []) {
    const u = fixUrl(im?.urlDefault || im?.url || im?.infoList?.find?.((x: any) => x?.imageScene?.includes?.("DFT"))?.url || im?.infoList?.[0]?.url);
    if (u && !out.includes(u)) out.push(u);
  }
  if (!out.length) { const og = fixUrl(meta(html, "og:image")); if (og) out.push(og); }
  return out;
}

async function fetchNote(url: string) {
  const tries = [UA_M, UA_D];
  let last = "";
  for (const ua of tries) {
    const r = await fetch(url, {
      redirect: "follow",
      headers: { "user-agent": ua, "accept": "text/html,application/xhtml+xml", "accept-language": "zh-CN,zh;q=0.9" },
      signal: AbortSignal.timeout(15000),
    }).catch((e) => new Response(String((e as Error).message || e), { status: 599 }));
    const html = await r.text();
    const finalUrl = r.url || url;
    const st = initialState(html);
    const n = findNote(st);
    const title = n?.title || meta(html, "og:title") || "";
    const desc = n?.desc || meta(html, "description") || meta(html, "og:description") || "";
    const vid = videoOf(n, html);
    const imgs = imagesOf(n, html);
    last = `${r.status} ${finalUrl.slice(0, 120)}`;
    const login = /\/login|website-login|captcha|verify/i.test(finalUrl) || (!n && /登录|验证/.test(html.slice(0, 4000)));
    if (r.ok && (n || title || desc) && !login) {
      return {
        ok: true, finalUrl, title: String(title).replace(/\s*-\s*小红书\s*$/, "").trim(), desc: String(desc).trim(),
        type: n?.type || (vid ? "video" : "normal"), video: vid, images: imgs.slice(0, 6),
        tags: (n?.tagList || []).map((t: any) => t?.name).filter(Boolean).slice(0, 10),
        status: r.status, ua: ua === UA_M ? "mobile" : "desktop", hadState: !!st, hadNote: !!n,
      };
    }
    if (login) last += " login";
  }
  return { ok: false, error: last };
}

const RECIPE = `你是家里做饭的助手。下面是一条小红书笔记（可能是视频，也可能是图文）。请把它整理成一道家常菜的菜谱。
要求：
- 只根据这条笔记里看得到、听得到、写着的内容整理；看不出来的份量可以按常见家常做法补，但别编新的步骤和食材。
- name：菜名，简短，像家里人叫的那样（4～8 个字），就是这道菜本身的名字；不要带表情、博主名或「某氏」「某某同款」「爆款」「教程」「做法」这类词。
- meal：早饭写 breakfast，其余写 dinner。
- cat：主料大类，只能是 fish / meat / egg / tofu / veg / staple 之一。
- ings：配料，一行一样，带份量，比如「排骨 500克」「生抽 2勺」。
- steps：做法，一步一句，写清火候、时间、怎么看熟，6～12 步。
- prep：需要提前准备的（比如提前腌、提前泡），没有就空字符串。
- 如果这条笔记根本不是在教做一道菜（比如探店、晒图、广告），ok 写 false，并在 why 里用一句话说为什么；不要编菜谱。
- 一条笔记里有好几道菜时，只取最主要的那一道，在 why 里提一句还有哪些。
只输出 JSON：{"ok":true/false,"name":"","meal":"dinner","cat":"meat","ings":[],"steps":[],"prep":"","why":""}`;

function parseOut(s: string) {
  const m = String(s).match(/\{[\s\S]*\}/);
  if (!m) throw new HttpErr(502, "no json");
  const o = JSON.parse(m[0]);
  const arr = (x: any) => (Array.isArray(x) ? x : []).map((t) => String(t || "").trim()).filter(Boolean).slice(0, 30);
  return {
    ok: o.ok !== false && !!String(o.name || "").trim(),
    name: String(o.name || "").replace(/[#【】\[\]「」《》🔥✨]/g, "").trim().slice(0, 20),
    meal: o.meal === "breakfast" ? "breakfast" : "dinner",
    cat: ["fish", "meat", "egg", "tofu", "veg", "staple"].includes(o.cat) ? o.cat : "",
    ings: arr(o.ings), steps: arr(o.steps), prep: String(o.prep || "").trim().slice(0, 80),
    why: String(o.why || "").trim().slice(0, 120),
  };
}

async function sha1(s: string) {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const h = String(body?.h || "");
  if (h.length < 24) return json({ error: "unknown household" }, 403);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: home } = await sb.from("mp_households").select("id").eq("id", h).maybeSingle();
  if (!home) return json({ error: "unknown household" }, 403);
  // 旧页面（没带 cap: "path"）认不得只有 path 的照片记录：不导入、不写记录，让它刷新（小管家 #141898）
  // 脱敏计数（小管家 #141941、#141949）：只记类别、带没带 cap、时间；不记家庭密钥和链接
  console.log(JSON.stringify({ ev: "mp-req", fn: "mp-import", task: "import", cap: body.cap === "path", t: new Date().toISOString() }));
  if (body.cap !== "path") return json({ error: "refresh", message: "请刷新页面" }, 426); // 不留 debug 口子（小管家 #141935）
  // 写入开关（小管家 #141939）：照片开关没打开，导入整个暂停（导入会存封面、写菜和照片记录）
  {
    const g = await writeGate("import", async (k: string) => { const { data, error } = await sb.from("mp_secrets").select("v").eq("k", k).maybeSingle(); if (error) throw error; return data?.v ?? null; });
    if (g) return json(g.body, g.status);
  }
  if (!KEYS.length) return json({ error: "no_key" }, 503);

  const deadline = Date.now() + 135000; // 云函数最多 150 秒
  const url = pickUrl(body.url || body.text || "");
  if (!url) return json({ error: "no_link" }, 400);
  if (!isXhs(url)) return json({ error: "not_xhs" }, 400);

  const note = await fetchNote(url);
  if (!note.ok) return json({ error: "cant_read", detail: (note as any).error }, 422);
  const n = note as any;

  const text = `标题：${n.title || "（无）"}\n正文：${(n.desc || "（无）").slice(0, 3000)}${n.tags.length ? "\n话题：" + n.tags.join("、") : ""}`;
  const errs: string[] = [];
  let out: any = null, model = "", via = "";
  // 1) 有视频：让模型看视频（画面 + 声音）
  if (n.video?.url) {
    try {
      const r = await ask([
        { role: "system", content: RECIPE },
        { role: "user", content: [
          { type: "video_url", video_url: { url: n.video.url }, fps: 1 },
          { type: "text", text: text + "\n\n请看完这个视频（包括口播和字幕），整理成菜谱。" },
        ] },
      ], VL_MODELS, deadline - 25000, errs);
      out = parseOut(r.out); model = r.model; via = "video"; goodVl = r.c;
    } catch (e) { errs.push("video: " + (e as Error).message.slice(0, 200)); }
  }
  // 2) 图文笔记，或者视频看不了：看图 + 正文
  if ((!out || !out.ok || !out.steps.length) && n.images.length) {
    try {
      const r = await ask([
        { role: "system", content: RECIPE },
        { role: "user", content: [
          ...n.images.slice(0, 6).map((u: string) => ({ type: "image_url", image_url: { url: u } })),
          { type: "text", text: text + (n.video?.url ? "\n\n（视频看不了，这几张是封面和截图）" : "") },
        ] },
      ], VL_MODELS, deadline - 10000, errs);
      const o = parseOut(r.out);
      if (!out || (o.ok && o.steps.length)) { out = o; model = r.model; via = "images"; }
    } catch (e) { errs.push("images: " + (e as Error).message.slice(0, 200)); }
  }
  // 3) 只剩正文
  if ((!out || !out.ok || !out.steps.length) && (n.desc || "").length > 30) {
    try {
      const r = await ask([{ role: "system", content: RECIPE }, { role: "user", content: text }], TEXT_MODELS, deadline, errs);
      const o = parseOut(r.out);
      if (!out || (o.ok && o.steps.length)) { out = o; model = r.model; via = "text"; }
    } catch (e) { errs.push("text: " + (e as Error).message.slice(0, 200)); }
  }
  if (!out) return json({ error: "ai_failed", detail: errs.slice(-3), ...(body.debug ? { note: n } : {}) }, 502);
  if (!out.ok || !out.steps.length) return json({ error: "not_recipe", why: out.why || "这条看不出是在教做菜", ...(body.debug ? { note: n, out, errs } : {}) }, 422);

  // 封面存进 mp-photos（小红书图片地址会过期，存一份自己的）
  let photo = "", photoPath = "";
  const cover = n.images[0];
  if (cover && Date.now() < deadline - 5000) {
    try {
      const img = await fetch(cover, { headers: { "user-agent": UA_M, referer: "https://www.xiaohongshu.com/" }, signal: AbortSignal.timeout(10000) });
      if (img.ok) {
        let type = img.headers.get("content-type") || "image/jpeg";
        let bytes = new Uint8Array(await img.arrayBuffer());
        try {
          const { Image } = await import("https://deno.land/x/imagescript@1.3.0/mod.ts");
          const im = await Image.decode(bytes);
          if (im.width > 720) im.resize(720, Image.RESIZE_AUTO);
          bytes = await im.encodeJPEG(80); type = "image/jpeg";
        } catch { /* webp 之类解不了：存原图 */ }
        if (bytes.length > 1000) {
          const ext = type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : type.includes("png") ? "png" : "jpg";
          // 路径不带家庭密钥（小管家 #140779 ②），跟 mp-ai 同一套家庭目录；回给手机的是 6 小时的临时链接，记录里只存 path
          // 家庭目录跟 mp-ai 同一个：mp_secrets 里 'photodir:<家庭密钥>'，没有就建一个随机的
          const dk = "photodir:" + h;
          let dir = String((await sb.from("mp_secrets").select("v").eq("k", dk).maybeSingle()).data?.v || "");
          if (!dir) {
            await sb.from("mp_secrets").upsert([{ k: dk, v: "f" + crypto.randomUUID().replace(/-/g, "").slice(0, 24) }], { onConflict: "k", ignoreDuplicates: true });
            dir = String((await sb.from("mp_secrets").select("v").eq("k", dk).maybeSingle()).data?.v || "");
          }
          const path = `${dir}/xhs-${crypto.randomUUID()}.${ext}`;
          const up = await sb.storage.from("mp-photos").upload(path, bytes, { contentType: type, upsert: true });
          if (!up.error) {
            photoPath = path;
            const sg = await sb.storage.from("mp-photos").createSignedUrl(path, 6 * 3600);
            photo = sg.data?.signedUrl || "";
          }
        }
      }
    } catch (e) { errs.push("cover: " + (e as Error).message.slice(0, 120)); }
  }

  // 写进家里的同步库
  let saved = false, same = false;
  const who = String(body.me || "").slice(0, 20) || "ai";
  if (!body.debug && !body.noSave) {
    try {
      const { data: ex } = await sb.from("mp_items").select("id").eq("household", h).eq("id", "dish:" + out.name).eq("deleted", false).maybeSingle();
      if (ex) same = true;
      else {
        const now = Date.now();
        const dish: Record<string, unknown> = { name: out.name, meal: out.meal, cat: out.cat || "meat", ings: out.ings, steps: out.steps, order: -Math.round(now / 1000), link: url, xhsAt: now, xhsBy: who };
        if (out.prep) dish.prep = out.prep;
        const items: unknown[] = [{ id: "dish:" + out.name, data: dish, by: who }];
        if (photoPath) items.push({ id: "photo:" + out.name, data: { path: photoPath, from: "xhs", t: now }, by: who });
        items.push({ id: "log:" + now + "-xhs" + Math.random().toString(36).slice(2, 6), data: { t: now, who, text: "菜谱里加了新菜：" + out.name + "（小红书）" }, by: who });
        const r = await pushServer(sb, h, items); // 服务端写新图，不看 base（mp_push_server）
        if (r.error) errs.push("save: " + r.error.message); else saved = true;
      }
    } catch (e) { errs.push("save: " + (e as Error).message.slice(0, 120)); }
  }

  return json({
    ...out, link: url, via, model, photo, photoPath, saved, same,
    ...(body.debug ? { note: { ...n }, errs } : {}),
  });
});
