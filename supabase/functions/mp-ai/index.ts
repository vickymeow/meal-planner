// 早饭晚饭的 AI 助手（Supabase Edge Function）
// - task "recipe"：给一道家常菜写详细的配料（带份量）和做法（火候、时间、怎么看熟）
// - task "suggest"：帮我想新菜，按口味（川菜、粤菜…）一次推荐 4 道，不重复家里已有的；只给菜名、一句话、主料（快），做法等要了再写
// - task "intent"：把一句话（语音转的字）变成 App 里要做的事
// - task "transcribe"：录音转文字（主屏 App 里浏览器自带的语音识别常常用不了）
// - task "photo"：给一道菜生成一张写实菜品照（通义万相 / Qwen-Image），存进 mp-photos，写进家里的同步库
// - task "tts"：把一段话读出来（Qwen 语音合成，温柔女声），返回音频地址
// - task "diag"：检查 key 和模型能不能用（不返回 key 本身）
// 用阿里云百炼 Qwen（OpenAI 兼容接口）；连接方式照旧版早饭 App（云函数 breakfast）实测能用的写法：
//   - key：先用 Token Plan（DASHSCOPE_API_KEY，sk-sp- 开头，包月），用不了再用按量付费的 QWEN_API_KEY（阿里云代金券自动抵扣）
//   - Token Plan 的 key 以 sk-sp- 开头，走 token-plan 专属地址；普通 key 走 dashscope-intl
//   - 对话必须带 enable_thinking: false（Qwen3 默认会先思考，JSON 模式下容易出错）
//   - 语音用 qwen-audio-3.0-asr-flash，走百炼原生接口，parameters.format 必填
// 可选设置：QWEN_BASE_URL / DASHSCOPE_BASE_URL（地址）、QWEN_MODEL / QWEN_CHAT_MODEL（对话模型）、QWEN_ASR_MODEL（语音模型）
// 只接受带正确家庭密钥（h）的请求。
import { createClient } from "npm:@supabase/supabase-js@2";
import { writeGate, pushServer, getMarker } from "../_shared/write-switch.js";
// 测试副本开关（小管家 #142103 ②）：部署 mp-ai-hotfix 这类测试副本时把这里改成 true，
// 照片写库就改用 mp_push_server_test / mp_photo_marker_test（只认测试家庭），找不到直接报错、不退回正式函数。正式 mp-ai 必须是 false。
const TEST_MODE = false;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const env = (k: string) => (Deno.env.get(k) || "").trim().replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "");
const SG_TP = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
const BJ_TP = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const INTL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
const SET_BASE = (env("QWEN_BASE_URL") || env("DASHSCOPE_BASE_URL")).replace(/\/+$/, "");
// 可用的 key：Token Plan 的（sk-sp- 开头，包月）优先，按量付费的在后（去重、去空）
const KEYS = [{ src: "QWEN_API_KEY", key: env("QWEN_API_KEY") }, { src: "DASHSCOPE_API_KEY", key: env("DASHSCOPE_API_KEY") }]
  .filter((k, i, a) => k.key && a.findIndex((x) => x.key === k.key) === i)
  .sort((a, b) => Number(b.key.startsWith("sk-sp-")) - Number(a.key.startsWith("sk-sp-")));
function basesFor(key: string) {
  if (SET_BASE) return [SET_BASE];
  return key.startsWith("sk-sp-") ? [SG_TP, BJ_TP] : [INTL, SG_TP];
}
const CHAT_MODEL = env("QWEN_MODEL") || env("QWEN_CHAT_MODEL");
const CHAT_CANDIDATES = [CHAT_MODEL, "qwen3.8-flash", "qwen3.6-flash", "qwen3.7-plus", "qwen3.6-plus", "qwen-flash", "qwen-turbo", "qwen-plus"]
  .filter((x, i, a) => x && a.indexOf(x) === i);
const ASR_CANDIDATES = [env("QWEN_ASR_MODEL"), "qwen-audio-3.0-asr-flash", "qwen3-asr-flash"].filter((x, i, a) => x && a.indexOf(x) === i);
// 记住能用的组合，下次直接用
let good: { key: string; src: string; base: string; model: string } | null = null;
let goodAsr: { key: string; base: string; model: string } | null = null;

class HttpErr extends Error { constructor(public status: number, msg: string) { super(msg); } }

async function chatOnce(key: string, base: string, model: string, messages: unknown[], jsonMode: boolean, temperature = 0.2) {
  const body: Record<string, unknown> = { model, stream: false, enable_thinking: false, temperature, messages };
  if (jsonMode) body.response_format = { type: "json_object" };
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const txt = await r.text();
  if (!r.ok) throw new HttpErr(r.status, `${model}@${new URL(base).host}: ${r.status} ${txt.slice(0, 200)}`);
  return String(JSON.parse(txt)?.choices?.[0]?.message?.content || "");
}
// 依次试：key → 地址 → 模型；401 换地址/换 key，404（套餐里没有这个模型）换模型
async function chat(messages: unknown[], jsonMode: boolean, prefer: string[] = [], temperature = 0.2): Promise<string> {
  const models = [...prefer, ...CHAT_CANDIDATES].filter((x, i, a) => a.indexOf(x) === i);
  if (good && !prefer.length) {
    try { return await chatOnce(good.key, good.base, good.model, messages, jsonMode, temperature); }
    catch (e) { if (!(e instanceof HttpErr) || ![401, 403, 404].includes(e.status)) throw e; good = null; }
  }
  let last: unknown = null;
  for (const k of KEYS) {
    for (const base of basesFor(k.key)) {
      let authFailed = false;
      for (const model of models) {
        try {
          const out = await chatOnce(k.key, base, model, messages, jsonMode, temperature);
          if (!prefer.length) good = { key: k.key, src: k.src, base, model };
          return out;
        } catch (e) {
          last = e;
          console.error("qwen chat failed", (e as Error).message);
          const st = (e as HttpErr).status;
          if (prefer.includes(model) && st !== 401) continue; // 想先用的模型用不了：直接换下一个
          if (st === 401 || st === 403) { authFailed = true; break; } // 这个地址不认这把 key
          if (st === 400 && jsonMode && /response_format|json/i.test((e as Error).message)) {
            return chat(messages, false, prefer, temperature); // 不支持 JSON 模式：不带格式要求再来
          }
          if (st !== 404 && st !== 400) throw e;
        }
      }
      if (!authFailed) break; // 地址认 key 但模型都不行，不用再换地址
    }
  }
  throw last || new Error("no key");
}
async function askJSON(system: string, user: string, schema: unknown, prefer: string[] = [], temperature = 0.2) {
  const content = await chat([
    { role: "system", content: system + "\n\n只输出一个 JSON 对象，不要输出其他文字。JSON 必须符合这个 JSON Schema：\n" + JSON.stringify(schema) },
    { role: "user", content: user },
  ], true, prefer, temperature);
  const m = String(content).match(/\{[\s\S]*\}/);
  if (!m) throw new HttpErr(502, "no json in reply");
  return JSON.parse(m[0]);
}

// ---- 录音转文字（百炼原生接口）----
async function asrOnce(key: string, base: string, model: string, b64: string, mime: string, fmt: string) {
  const url = new URL(base).origin + "/api/v1/services/aigc/multimodal-generation/generation";
  const body = { model, input: { messages: [{ role: "user", content: [{ audio: `data:${mime};base64,${b64}` }] }] }, parameters: { format: fmt, sample_rate: 16000, language_hints: ["zh"] } };
  const r = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(body) });
  const raw = await r.text();
  let text = "";
  try { const j = JSON.parse(raw); text = String(j.text || j.sentence?.text || j.output?.text || j.output?.sentence?.text || j.output?.choices?.[0]?.message?.content?.[0]?.text || "").trim(); } catch { /* 不是 JSON */ }
  return { ok: r.ok, status: r.status, text, raw };
}
async function transcribe(b64: string, mime: string): Promise<{ text: string } | { error: string; status: number }> {
  const fmt = /wav/.test(mime) ? "wav" : /webm/.test(mime) ? "webm" : /ogg/.test(mime) ? "ogg" : /mpeg|mp3/.test(mime) ? "mp3" : /aac/.test(mime) ? "aac" : "mp4";
  const tries: { key: string; base: string; model: string }[] = [];
  if (goodAsr) tries.push(goodAsr);
  for (const k of KEYS) for (const base of basesFor(k.key)) for (const model of ASR_CANDIDATES) tries.push({ key: k.key, base, model });
  let lastErr = "";
  for (const t of tries) {
    const r = await asrOnce(t.key, t.base, t.model, b64, mime, fmt);
    if (r.ok) { goodAsr = t; return r.text ? { text: r.text } : { error: "no_speech", status: 422 }; }
    lastErr = `${t.model}@${new URL(t.base).host}: ${r.status} ${r.raw.slice(0, 200)}`;
    console.error("qwen asr failed", lastErr);
    if (r.status === 400 && !/url error|model/i.test(r.raw)) return { error: "no_speech", status: 422 }; // 接口通了，但没听到人声
  }
  return { error: "asr_failed", status: 502 };
}

// ---- 百炼原生接口（生图、语音合成）：先用 Token Plan（包月），用不了再用按量付费的 key（代金券抵扣）----
function nativeTries() {
  const out: { key: string; origin: string }[] = [];
  for (const k of KEYS) for (const base of basesFor(k.key)) {
    const origin = new URL(base).origin;
    if (!out.some((x) => x.key === k.key && x.origin === origin)) out.push({ key: k.key, origin });
  }
  return out;
}
async function nativePost(t: { key: string; origin: string }, path: string, body: unknown, async = false, timeoutMs = 60000) {
  const headers: Record<string, string> = { authorization: "Bearer " + t.key, "content-type": "application/json" };
  if (async) headers["X-DashScope-Async"] = "enable";
  const r = await fetch(t.origin + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    .catch((e) => new Response(String((e as Error).message || e), { status: 599 }));
  const raw = await r.text();
  let j: any = null; try { j = JSON.parse(raw); } catch { /* */ }
  return { ok: r.ok, status: r.status, j, raw };
}
// Token Plan 现在带的生图模型是 wan2.7-image / qwen-image-3.0-pro（2026-11 起旧的 wan2.2、qwen-image-plus 在套餐里没有了）
const IMG_NEW = ["wan2.7-image", "qwen-image-3.0-pro", "wan2.7-image-pro", "qwen-image-3.0", "qwen-image-2.0"];
const IMG_SYNC = [env("QWEN_IMAGE_MODEL"), ...IMG_NEW, "qwen-image-plus", "qwen-image"].filter((x, i, a) => x && a.indexOf(x) === i);
const IMG_ASYNC = ["wan2.2-t2i-flash", "wan2.2-t2i-plus", "wanx2.1-t2i-turbo"];
let goodImg: { t: { key: string; origin: string }; model: string; async: boolean } | null = null;
// 可选：生图专用的按量付费 key（dashscope-intl）。不设也行，Token Plan 的 key 用 wan2.7-image 能画（2026-12-10 实测）
const IMG_KEY = env("QWEN_IMAGE_KEY");
function imageTries() {
  const out: { key: string; origin: string }[] = [];
  if (IMG_KEY) out.push({ key: IMG_KEY, origin: new URL(INTL).origin });
  // 按量付费的 key 在前，Token Plan 在后
  for (const t of nativeTries().sort((a, b) => Number(a.key.startsWith("sk-sp-")) - Number(b.key.startsWith("sk-sp-"))))
    if (!out.some((x) => x.key === t.key && x.origin === t.origin)) out.push(t);
  return out;
}
// 生成一张图，返回临时图片地址（24 小时内有效）。整体最多 110 秒，免得云函数被掐断、手机一直显示「在画」
async function genImage(prompt: string): Promise<string> {
  const combos: { t: { key: string; origin: string }; model: string; async: boolean }[] = [];
  if (goodImg) combos.push(goodImg);
  // 先试新模型（同步接口），旧模型排后面
  for (const t of imageTries()) for (const m of IMG_SYNC.filter((x) => !["qwen-image-plus", "qwen-image"].includes(x))) combos.push({ t, model: m, async: false });
  for (const t of imageTries()) {
    for (const m of IMG_ASYNC) combos.push({ t, model: m, async: true });
    for (const m of ["qwen-image-plus", "qwen-image"]) combos.push({ t, model: m, async: false });
  }
  const deadline = Date.now() + 110000;
  const badOrigin = new Set<string>(); // key 在这个地址不认（401/403）：这个地址别的模型也不用试了
  let last = "";
  for (const c of combos) {
    const ok = c.t.key + "@" + c.t.origin;
    if (badOrigin.has(ok)) continue;
    if (Date.now() > deadline - 15000) { last = last || "timeout"; break; }
    if (!c.async) {
      const r = await nativePost(c.t, "/api/v1/services/aigc/multimodal-generation/generation", {
        model: c.model, input: { messages: [{ role: "user", content: [{ text: prompt }] }] },
        parameters: IMG_NEW.includes(c.model) || c.model === env("QWEN_IMAGE_MODEL")
          ? { size: "1328*1328", n: 1, watermark: false }
          : { size: "1328*1328", watermark: false, prompt_extend: false, negative_prompt: "文字, 水印, logo, 人手, 人脸, 卡通, 插画" },
      }, false, Math.max(5000, Math.min(60000, deadline - Date.now())));
      const url = r.j?.output?.choices?.[0]?.message?.content?.find?.((x: any) => x.image)?.image;
      if (r.ok && url) { goodImg = c; return url; }
      if (r.status === 401 || r.status === 403) badOrigin.add(ok);
      last = `${c.model}@${new URL(c.t.origin).host}: ${r.status} ${r.raw.slice(0, 160)}`;
      console.error("img failed", last); continue;
    } else {
      const r = await nativePost(c.t, "/api/v1/services/aigc/text2image/image-synthesis", {
        model: c.model, input: { prompt, negative_prompt: "文字, 水印, logo, 人手, 人脸, 卡通, 插画" },
        parameters: { size: "1024*768", n: 1, watermark: false },
      }, true, 20000);
      const id = r.j?.output?.task_id;
      if (!r.ok || !id) {
        if (r.status === 401 || r.status === 403) badOrigin.add(ok);
        last = `${c.model}@${new URL(c.t.origin).host}: ${r.status} ${r.raw.slice(0, 160)}`; console.error("img failed", last); continue;
      }
      for (let i = 0; i < 40 && Date.now() < deadline; i++) { // 最多等 60 秒
        await new Promise((res) => setTimeout(res, 1500));
        const q = await fetch(c.t.origin + "/api/v1/tasks/" + id, { headers: { authorization: "Bearer " + c.t.key }, signal: AbortSignal.timeout(15000) }).catch(() => null);
        if (!q) continue;
        const qj: any = await q.json().catch(() => ({}));
        const st = qj?.output?.task_status;
        if (st === "SUCCEEDED") { const url = qj.output.results?.[0]?.url; if (url) { goodImg = c; return url; } break; }
        if (st === "FAILED" || st === "UNKNOWN" || st === "CANCELED") { last = `${c.model}: ${st} ${JSON.stringify(qj.output).slice(0, 160)}`; break; }
      }
    }
    console.error("img failed", last);
  }
  throw new HttpErr(502, "image: " + last);
}
const TTS_MODELS = [env("QWEN_TTS_MODEL"), "qwen3-tts-flash", "qwen-tts"].filter((x, i, a) => x && a.indexOf(x) === i);
const TTS_VOICE = env("QWEN_TTS_VOICE") || "Cherry";
let goodTts: { t: { key: string; origin: string }; model: string } | null = null;
async function tts(text: string): Promise<string> {
  const combos: { t: { key: string; origin: string }; model: string }[] = [];
  if (goodTts) combos.push(goodTts);
  for (const t of nativeTries()) for (const m of TTS_MODELS) combos.push({ t, model: m });
  let last = "";
  for (const c of combos) {
    const r = await nativePost(c.t, "/api/v1/services/aigc/multimodal-generation/generation", {
      model: c.model, input: { text, voice: TTS_VOICE, language_type: "Chinese" },
    });
    const url = String(r.j?.output?.audio?.url || "").replace(/^http:\/\//, "https://"); // 网站是 https，音频也要 https
    if (r.ok && url) { goodTts = c; return url; }
    last = `${c.model}@${new URL(c.t.origin).host}: ${r.status} ${r.raw.slice(0, 160)}`;
    console.error("tts failed", last);
  }
  throw new HttpErr(502, "tts: " + last);
}
async function sha1(s: string) {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
// 家庭目录：每家一个独立随机 id，存在 mp_secrets 里 k = 'photodir:<家庭密钥>'（Codex #140780、#140819）。
// 跟密钥没有计算关系：换密钥时把这一行改到新密钥名下，旧照片照样能签；旧密钥那一行删掉，就再也签不了
async function famDir(h: string, sbc = sbAdmin()) {
  const k = "photodir:" + h;
  const { data } = await sbc.from("mp_secrets").select("v").eq("k", k).maybeSingle();
  if (data?.v) return String(data.v);
  const id = "f" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  await sbc.from("mp_secrets").upsert([{ k, v: id }], { onConflict: "k", ignoreDuplicates: true });
  const { data: again } = await sbc.from("mp_secrets").select("v").eq("k", k).maybeSingle(); // 两台手机同时来，以先写进去的为准
  return String(again?.v || id);
}
let _sbAdmin: ReturnType<typeof createClient> | null = null;
function sbAdmin() { return _sbAdmin || (_sbAdmin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)); }
const SIGN_TTL = 6 * 3600; // 临时链接 6 小时过期
// 读 mp_secrets 一行（给写入开关用）；读出错就 throw，开关按暂停处理
function readSecret(sbc: ReturnType<typeof createClient>) {
  return async (k: string) => { const { data, error } = await sbc.from("mp_secrets").select("v").eq("k", k).maybeSingle(); if (error) throw error; return data?.v ?? null; };
}

const RECIPE_SCHEMA = {
  type: "object",
  properties: {
    cat: { type: "string", enum: ["fish", "meat", "egg", "tofu", "veg", "staple"] },
    ings: { type: "array", items: { type: "string" } },
    steps: { type: "array", items: { type: "string" } },
    prep: { type: "string" },
  },
  required: ["cat", "ings", "steps", "prep"],
  additionalProperties: false,
};

const SUGGEST_SCHEMA = {
  type: "object",
  properties: {
    dishes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          blurb: { type: "string" },
          cat: { type: "string", enum: ["fish", "meat", "egg", "tofu", "veg", "staple"] },
          ings: { type: "array", items: { type: "string" } },
        },
        required: ["name", "blurb", "cat", "ings"],
        additionalProperties: false,
      },
    },
  },
  required: ["dishes"],
  additionalProperties: false,
};

const INTENT_SCHEMA = {
  type: "object",
  properties: {
    actions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["home", "wish", "dinner", "breakfast", "buy", "bf_switch"] },
          date: { type: "string" },
          dish: { type: "string" },
          on: { type: "boolean" },
          meal: { type: "string", enum: ["all", "bf", "dn"] },
          level: { type: "integer", enum: [1, 2, 3] },
          qty: { type: "string" },
        },
        required: ["type", "date", "dish", "on", "meal", "level", "qty"],
        additionalProperties: false,
      },
    },
    reply: { type: "string" },
  },
  required: ["actions", "reply"],
  additionalProperties: false,
};

const INTENT_RULES = `你是一个家庭做饭 App 里的语音助手。家里 4 个人：妈妈（做饭的人）、爸爸、Vicky（女儿）、小陈。
你会收到一句中文口语（可能是语音转的字，有错别字），以及说话的人、今天往后 14 天的日期（每个日期后面写了是今天/明天/这周几/下周几）、菜谱里的菜名。
把这句话拆成 App 能执行的动作，只用下面这几种：
- home：说话的人某天在不在家吃饭。on=true 在家，on=false 不在家。date 必填。meal：只说早饭/早上 = bf，只说晚饭/晚上 = dn，没说或整天 = all。
- wish：说话的人想吃某道菜（不绑定日子）。dish 必填；level 1=想吃 2=很想吃 3=超想吃，没说就 2。
- dinner：把某道菜定进某天晚饭。只有说话的人是妈妈时才用；date 和 dish 必填。
- breakfast：说话的人某天早饭吃什么。date 和 dish 必填。
- buy：加进买菜清单。dish 写要买的东西，qty 写份量（没说就空）。
- bf_switch：说话的人以后吃不吃早饭。on=true 吃，on=false 不吃。
规则：
- date 只能用给你的日期（YYYY-MM-DD），「今天」「明天」「周三」「这周末」要换成对应日期；一句话涉及好几天就拆成好几个动作。
- 一个礼拜从周一开始算。「下周四」「下星期四」「下礼拜四」是下一个礼拜的周四，对上日期后面写着「下周四」的那天，千万不要当成今天或这周的周四；只说「周四」是最近的那个周四（今天就是周四就是今天）。用不到的字段：date 和 dish 和 qty 填空字符串，on 填 true，meal 填 all，level 填 2。
- 菜名尽量对上菜谱里已有的菜名（比如「鱼」「红烧肉」）；对不上就用说话人的原话里的菜名，去掉「做」「吃」「来个」这类字。
- 家里人（不是妈妈）说「周二晚上做鱼」这种，当成 wish（想吃），不要用 dinner。
- 听不懂或者跟吃饭无关，actions 给空数组。
- reply：用一句很短的中文复述你听懂的内容，给老人看，不要超过 30 个字。`;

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

  // 脱敏计数（小管家 #141941、#141949）：只记哪一类请求、带没带 cap、时间；不记家庭密钥、不记内容。看「还有没有旧页面」用
  console.log(JSON.stringify({ ev: "mp-req", fn: "mp-ai", task: String(body.task || "").slice(0, 20), cap: body.cap === "path", t: new Date().toISOString() }));
  if (!KEYS.length) return json({ error: "no_key" }, 503);

  // 诊断：试一句话，报告哪把 key、哪个地址、哪个模型能用（不返回 key 本身）
  if (body.task === "diag") {
    const keys = KEYS.map((k) => ({ src: k.src, length: k.key.length, tokenPlan: k.key.startsWith("sk-sp-"), startsWithSk: k.key.startsWith("sk-") }));
    try {
      const reply = await chat([{ role: "user", content: "回复一个字：好" }], false);
      return json({ ok: true, keys, using: good && { src: good.src, base: good.base, model: good.model }, reply: reply.slice(0, 20) });
    } catch (e) {
      return json({ ok: false, keys, error: (e as Error).message.slice(0, 300) });
    }
  }
  if (body.task === "transcribe") {
    const b64 = String(body.audio || "").replace(/^data:[^,]*,/, "");
    if (b64.length < 600) return json({ error: "no_speech" }, 422);
    if (b64.length > 8_000_000) return json({ error: "too_long" }, 413);
    const r = await transcribe(b64, String(body.mime || "audio/mp4"));
    return "text" in r ? json(r) : json({ error: r.error }, r.status);
  }

  // 换临时链接（小管家 #140779 ①）：只给这个家目录下的文件签，几小时就过期；别家的、旧路径（带密钥的）一律不签
  if (body.task === "sign") {
    const dir = (await famDir(h)) + "/";
    const paths = (Array.isArray(body.paths) ? body.paths : []).map(String).filter((p: string) => p.startsWith(dir) && !p.includes("..")).slice(0, 100);
    if (!paths.length) return json({ urls: {}, ttl: SIGN_TTL });
    const { data, error } = await sb.storage.from("mp-photos").createSignedUrls(paths, SIGN_TTL);
    if (error) return json({ error: "sign_failed" }, 502);
    const urls: Record<string, string> = {};
    for (const x of data || []) if (x.path && x.signedUrl && !x.error) urls[x.path] = x.signedUrl;
    return json({ urls, ttl: SIGN_TTL });
  }
  // 旧页面（没带 cap: "path"）认不得只有 path 的照片记录：不生成、不写记录，让它刷新（小管家 #141898）
  if (body.task === "photo" && body.cap !== "path") return json({ error: "refresh", message: "请刷新页面" }, 426);
  // 写入开关（小管家 #141939）：照片开关没打开就不生成
  if (body.task === "photo") { const g = await writeGate("photo", readSecret(sb)); if (g) return json(g.body, g.status); }
  // 生成菜品照：存进 mp-photos，再写进家里的同步库（全家手机都能看到）
  if (body.task === "photo") {
    const name = String(body.name || "").trim().slice(0, 30);
    if (!name) return json({ error: "no name" }, 400);
    const hint = String(body.hint || "").slice(0, 160);
    // 开始画之前记下这道菜照片现在的标记；画好写回时比对，期间有人换了图、删了图就不写（小管家 #142024、#142110）。
    // 取不到标记就不开始画（不能带空 expect 去写，那等于无条件写入）
    let expect: string;
    try { expect = await getMarker(sb, h, "photo:" + name, { testMode: TEST_MODE }); }
    catch (e) { console.error("marker", (e as Error).message); return json({ error: "marker_failed", message: "现在画不了，等一下再试" }, 503); }
    // 先让 Qwen 用一句话描述这道菜做好后的样子（菜名不一定看得出来，比如小酥肉是炸的肉条）
    let looks = "";
    try {
      looks = (await chat([{ role: "user", content: `用一句话（40 字以内）描述中国家常菜「${name}」做好后盛在盘里的样子：形状、颜色、配菜，只写看得见的。${hint ? "用料：" + hint : ""}` }], false)).replace(/\s+/g, " ").slice(0, 80);
    } catch { /* 描述不出来就只用菜名 */ }
    const prompt = `一道中国家常菜「${name}」的实拍照片。${looks || (hint ? "主要用料：" + hint + "。" : "")}盛在家里常用的盘子或碗里，放在木头餐桌上，暖色自然光，俯拍略带角度，看起来新鲜好吃，像手机随手拍的真实照片，画面里只有这道菜，没有文字。`;
    try {
      const tmp = await genImage(prompt);
      const img = await fetch(tmp);
      if (!img.ok) throw new HttpErr(502, "download " + img.status);
      let type = img.headers.get("content-type") || "image/png";
      let bytes = new Uint8Array(await img.arrayBuffer());
      // 缩到 720 宽、转 JPEG，手机上加载快（一张约 80KB）；转不了就存原图
      try {
        // 用到才加载（纯 WebAssembly 版）；加载失败只是不压缩，不影响别的功能
        const { Image } = await import("https://deno.land/x/imagescript@1.3.0/mod.ts");
        const im = await Image.decode(bytes);
        if (im.width > 720) im.resize(720, Image.RESIZE_AUTO);
        bytes = await im.encodeJPEG(80);
        type = "image/jpeg";
      } catch (e) { console.error("compress failed", (e as Error).message); }
      // 路径不再带家庭密钥（小管家 #140779 ②）：<家庭目录（密钥算出来的，反推不回去）>/<随机 id>；记录里只存 path，看的时候走 task "sign" 换临时链接
      const path = `${await famDir(h)}/${crypto.randomUUID()}.${type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : "png"}`;
      const up = await sb.storage.from("mp-photos").upload(path, bytes, { contentType: type, upsert: true });
      if (up.error) throw new HttpErr(502, "upload " + up.error.message);
      // 看写入结果（小管家 #142055 ③、#142066 ①）：写失败、或者画的期间有人换了图（stale），都不能当成功回给手机
      const w = await pushServer(sb, h, [{ id: "photo:" + name, data: { path, ai: true, t: Date.now() }, by: "ai", expect }], { testMode: TEST_MODE, noFallback: true });
      if (w.error) throw new HttpErr(502, "save " + (w.error.message || "failed"));
      // 已经传上去的文件先留着，不删（小管家 #142055 ①）
      if (w.skipped.length) return json({ error: "stale", message: "画的时候照片已经换过了，没盖上去", skipped: w.skipped }, 409);
      return json({ path, looks, bytes: bytes.length });
    } catch (e) {
      console.error("photo error", (e as Error).message);
      // 家里人点「AI 画一张 / 再换一张」的：失败了原来的照片留着；自动配图的才记「失败」（24 小时内不再自动试）
      // 失败状态记在单独的 photojob:<菜>（小管家 #141964），不碰 photo:<菜>，免得把有效照片记录盖掉
      // 测试模式下也不碰正式 mp_push（小管家 #142105）
      if (!body.manual) {
        const job = [{ id: "photojob:" + name, data: { failed: true, t: Date.now() }, by: "ai" }];
        if (TEST_MODE) await pushServer(sb, h, job, { testMode: true }); else await sb.rpc("mp_push", { h, items: job });
      }
      return json({ error: "photo_failed", detail: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  // 读出来：返回音频地址
  // 同一段话只生成一次：存进 mp-tts/{家}/，下次（哪部手机都行）直接拿，点了马上读
  if (body.task === "tts") {
    const text = String(body.text || "").trim().slice(0, 500);
    if (!text) return json({ error: "no text" }, 400);
    // 跟照片一样（小管家 #140817）：路径不带家庭密钥，用家庭目录；回给手机的是临时链接（存储改私有以后也能放）
    const path = `${await famDir(h, sb)}/${await sha1(TTS_VOICE + "|" + text)}.wav`;
    const signTts = async () => { const s = await sb.storage.from("mp-tts").createSignedUrl(path, SIGN_TTL); return s.data?.signedUrl || ""; };
    try {
      const ex = await sb.storage.from("mp-tts").list(path.split("/")[0], { search: path.split("/")[1], limit: 1 });
      if (ex.data && ex.data.some((f) => f.name === path.split("/")[1])) { const u = await signTts(); if (u) return json({ url: u, cached: true }); }
    } catch { /* 没存过 */ }
    // 写入开关（小管家 #141939）：缓存没命中、要新生成录音时，录音开关没打开就不生成
    { const g = await writeGate("tts", readSecret(sb)); if (g) return json(g.body, g.status); }
    try {
      const tmp = await tts(text);
      try {
        const a = await fetch(tmp);
        if (a.ok) {
          const bytes = new Uint8Array(await a.arrayBuffer());
          const up = await sb.storage.from("mp-tts").upload(path, bytes, { contentType: "audio/wav", upsert: true });
          if (!up.error) { const u = await signTts(); if (u) return json({ url: u }); }
          console.error("tts upload", up.error.message);
        }
      } catch (e) { console.error("tts store", (e as Error).message); }
      return json({ url: tmp });
    } catch (e) { console.error("tts error", (e as Error).message); return json({ error: "tts_failed" }, 502); }
  }

  let system: string, user: string, schema: Record<string, unknown>;
  if (body.task === "recipe") {
    const name = String(body.name || "").slice(0, 40);
    if (!name) return json({ error: "no name" }, 400);
    const had = (Array.isArray(body.ings) ? body.ings : []).map(String).slice(0, 12).join("、");
    const oldSteps = (Array.isArray(body.steps) ? body.steps : []).map(String).slice(0, 10).join(" / ").slice(0, 600);
    system = "你帮一位中国妈妈写家常菜谱。全部用简体中文，份量按一家 4 口。要写得详细、照着做就能成功，像有经验的家庭厨师手把手教。";
    user = `菜名：${name}（${body.meal === "breakfast" ? "早饭" : "晚饭"}）${had ? "\n家里原来写的配料（尽量沿用，可以补全份量和漏掉的调料）：" + had : ""}${oldSteps ? "\n家里原来的做法（照这个思路和做法写详细，不要换成别的做法）：" + oldSteps : ""}
不要加家里原来没有的主料（比如原来没有鸡蛋就别加鸡蛋），可以补调料和份量。
写出：
- cat：主料分类，fish 鱼 / meat 肉（含鸡鸭虾）/ egg 蛋 / tofu 豆腐 / veg 青菜素菜 / staple 主食面点
- ings：配料，主料和调料都要有份量（复杂的菜 6 到 12 样；简单的早饭几样就够，不要硬凑），每样写成「名字 份量」，名字和份量之间一个空格，比如「排骨 500克」「生抽 2 勺」「盐 半小勺」「姜 3 片」
- steps：做法按先后顺序，炒菜炖菜 6 到 10 步，简单的早饭 4 到 6 步就够。每步一到两句话，写清楚：怎么切（切多大）、用大火中火还是小火、大概几分钟、看到什么样子就好了（比如「炒到边上微微发黄」「筷子能轻松戳透」）。关键的小窍门写进对应那一步里（比如「肉要冷水下锅」「鱼下锅前擦干，不粘锅」）。不要写序号。买来就能直接吃的（比如面包、冷冻包子），就写清楚怎么热、热多久、怎么配着吃。
- prep：需要提前买、提前泡、提前腌或解冻的，一句话；不需要就空字符串`;
    schema = RECIPE_SCHEMA;
  } else if (body.task === "suggest") {
    // 帮我想新菜：按口味（川菜、粤菜…）一次想 4 道，不重复家里已有的和看过的
    const meal = body.meal === "breakfast" ? "早饭" : "晚饭";
    const style = String(body.style || "").slice(0, 20);
    const avoid = (Array.isArray(body.avoid) ? body.avoid : []).map(String).slice(-150).join("、");
    system = "你给一个住在美国的中国家庭（一家 4 口）推荐家常菜。全部用简体中文。";
    user = `推荐 4 道${style ? "「" + style + "」" : "各种口味的"}${meal}。
要求：家里厨房就能做，食材在华人超市（比如 Weee、99 大华）买得到；4 道的主料要不一样，不要全是猪肉。
不要推荐这些（家里已经有，或者刚看过）：${avoid || "无"}
每道只写（越短越好，不要写做法）：
- name：常见的菜名，不加形容词
- blurb：一句话（15 字以内）说这道菜好在哪
- cat：主料分类，fish 鱼 / meat 肉（含鸡鸭虾）/ egg 蛋 / tofu 豆腐 / veg 青菜素菜 / staple 主食面点
- ings：主要食材 2 到 4 样，只写名字，比如「牛肉」「豆芽」`;
    schema = SUGGEST_SCHEMA;
  } else if (body.task === "intent") {
    const text = String(body.text || "").slice(0, 300);
    if (!text) return json({ error: "no text" }, 400);
    system = INTENT_RULES;
    user = JSON.stringify({
      说话的人: String(body.me || ""),
      今天往后14天: (body.days || []).slice(0, 14),
      早饭菜谱: (body.breakfast || []).slice(0, 80),
      晚饭菜谱: (body.dinner || []).slice(0, 120),
      这句话: text,
    });
    schema = INTENT_SCHEMA;
  } else {
    return json({ error: "unknown task" }, 400);
  }

  try {
    // 菜谱要写得好：先用 plus 模型，套餐里没有再用 flash
    // 想新菜要多一点变化（温度高一点），其他保持稳定
    const out: any = await askJSON(system, user, schema, body.task === "recipe" ? ["qwen3.7-plus", "qwen3.6-plus", "qwen-plus"] : [], body.task === "suggest" ? 0.9 : 0.2);
    if (body.task === "recipe") {
      out.ings = (Array.isArray(out.ings) ? out.ings : []).map(String).slice(0, 14);
      out.steps = (Array.isArray(out.steps) ? out.steps : []).map((x: unknown) => String(x).replace(/^\s*(第?\d+步?[.、．:：)）]\s*)/, "")).slice(0, 12);
      out.prep = String(out.prep || "");
      if (!["fish", "meat", "egg", "tofu", "veg", "staple"].includes(out.cat)) out.cat = "veg";
    } else if (body.task === "suggest") {
      const cats = ["fish", "meat", "egg", "tofu", "veg", "staple"];
      out.dishes = (Array.isArray(out.dishes) ? out.dishes : []).filter((d: any) => d && d.name).slice(0, 4).map((d: any) => ({
        name: String(d.name).trim().slice(0, 20),
        blurb: String(d.blurb || "").slice(0, 80),
        cat: cats.includes(d.cat) ? d.cat : "veg",
        ings: (Array.isArray(d.ings) ? d.ings : []).map(String).slice(0, 6),
      }));
    } else {
      out.actions = (Array.isArray(out.actions) ? out.actions : []).filter((a: any) => a && ["home", "wish", "dinner", "breakfast", "buy", "bf_switch"].includes(a.type));
      out.reply = String(out.reply || "");
    }
    return json(out);
  } catch (e) {
    const status = (e as any)?.status;
    console.error("mp-ai error", status, (e as Error)?.message);
    return json({ error: "ai_failed", status: status || null }, 502);
  }
});
