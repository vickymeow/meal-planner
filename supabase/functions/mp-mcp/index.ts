// 早饭晚饭的 MCP 服务（Supabase Edge Function）：让别的 agent（Claude、Codex、Kylon…）读写家里的菜单。
// 协议：MCP Streamable HTTP，无状态，只用 POST + JSON 回复。
// 地址：https://<项目>.supabase.co/functions/v1/mp-mcp?key=<agent 密钥>
//   也可以用请求头 Authorization: Bearer <agent 密钥>
// agent 密钥存在 mp_secrets 表里，k = "mcp:<密钥>"，v = 家庭密钥。一个 agent 一把，删掉那一行就收回。
//   新建：insert into mp_secrets(k, v) values ('mcp:' || encode(extensions.gen_random_bytes(18),'hex'), '<家庭密钥>');
// 写入走 mp_push（跟手机一样），所以家里人手机上几秒内就能看到；会照 App 的写法留一条「家里动态」，触发通知。
// 部署：verify_jwt 要关掉（密钥自己验）。
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const TZ = Deno.env.get("MP_TZ") || "America/Los_Angeles";
const PEOPLE: Record<string, string> = { mom: "妈妈", dad: "爸爸", vicky: "Vicky", chen: "小陈" };
const ORDER = ["vicky", "chen", "dad", "mom"];
const CATS = ["pork", "beef", "chicken", "fish", "shrimp", "egg", "tofu", "leafy", "root", "soup", "staple"];
const BF_SKIP = "今天不吃", BF_ANY = "随便", BF_FALLBACK = "鸡蛋三明治";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// ---------- 数据 ----------
type Item = { id: string; data: any; at?: string; by?: string };
async function pullAll(h: string): Promise<Map<string, Item>> {
  const { data, error } = await sb.rpc("mp_pull", { h, since: null });
  if (error) throw new Error("读不到数据：" + error.message);
  const m = new Map<string, Item>();
  for (const it of (data as any).items || []) if (!it.deleted) m.set(it.id, it);
  return m;
}
async function push(h: string, ops: { id: string; data?: unknown; deleted?: boolean }[], by: string) {
  const { error } = await sb.rpc("mp_push", { h, items: ops.map((o) => ({ ...o, by })) });
  if (error) throw new Error("写不进去：" + error.message);
}
const rnd = () => Math.random().toString(36).slice(2, 8);
const logOp = (who: string, text: string, to?: string[]) => {
  const t = Date.now();
  return { id: `log:${t}-${rnd()}`, data: to && to.length ? { t, who, text, to } : { t, who, text } };
};

function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function addDays(iso: string, n: number) {
  const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
function dayName(iso: string) {
  const t = today();
  if (iso === t) return "今天";
  if (iso === addDays(t, 1)) return "明天";
  if (iso === addDays(t, 2)) return "后天";
  return WEEK[new Date(iso + "T12:00:00Z").getUTCDay()] + "(" + iso.slice(5) + ")";
}

// ---------- 参数检查 ----------
class Bad extends Error {}
function date(v: unknown, name = "date") {
  const s = String(v ?? "").trim();
  if (s === "today" || s === "今天") return today();
  if (s === "tomorrow" || s === "明天") return addDays(today(), 1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Bad(`${name} 要写成 YYYY-MM-DD（或 today / tomorrow）`);
  return s;
}
function person(v: unknown, name = "person") {
  const s = String(v ?? "").trim().toLowerCase();
  if (!PEOPLE[s]) throw new Bad(`${name} 只能是 mom / dad / vicky / chen`);
  return s;
}
function names(v: unknown, name = "dishes") {
  if (!Array.isArray(v)) throw new Bad(`${name} 要是菜名的数组`);
  const out = [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
  if (out.some((n) => n.length > 60)) throw new Bad("菜名太长了");
  return out;
}
function dishName(v: unknown) {
  const s = String(v ?? "").trim();
  if (!s || s.length > 60) throw new Bad("要有菜名（60 字以内）");
  return s;
}
const noteOf = (v: unknown) => String(v ?? "").trim().slice(0, 60);

// ---------- 读 ----------
function bfPicks(m: Map<string, Item>, d: string, p: string): string[] {
  const b = m.get(`bf:${d}:${p}`)?.data;
  if (!b) return [];
  return b.dishes?.length ? b.dishes : b.dish ? [b.dish] : [];
}
// 在不在家：早饭 bf、晚饭 dn 分开；旧数据只有 v（整天）
function homeState(m: Map<string, Item>, d: string, p: string) {
  const x = m.get(`home:${d}:${p}`)?.data;
  const all = !(x && x.v === false);
  return { bf: typeof x?.bf === "boolean" ? x.bf : all, dn: typeof x?.dn === "boolean" ? x.dn : all };
}
function homeWords(st: { bf: boolean; dn: boolean }) {
  return st.bf && st.dn ? "在家吃饭" : !st.bf && !st.dn ? "不在家吃饭" : !st.bf ? "早饭不在家吃" : "晚饭不在家吃";
}
function list(m: Map<string, Item>, prefix: string) {
  return [...m.values()].filter((x) => x.id.startsWith(prefix));
}

function overview(m: Map<string, Item>, start: string, n: number) {
  const days = [];
  for (let i = 0; i < n; i++) {
    const d = addDays(start, i);
    const people = ORDER.map((p) => {
      const st = homeState(m, d, p);
      const off = !!m.get("bfoff:" + p)?.data?.v;
      const picks = bfPicks(m, d, p);
      let breakfast: string[];
      if (!st.bf || off || picks[0] === BF_SKIP) breakfast = [BF_SKIP];
      else breakfast = picks.length ? picks : [BF_FALLBACK + "（没点，默认）"];
      const note = m.get(`bf:${d}:${p}`)?.data?.note;
      return { person: p, name: PEOPLE[p], home_breakfast: st.bf, home_dinner: st.dn, breakfast, ...(note && st.bf ? { breakfast_note: note } : {}) };
    });
    const dn = m.get("dinner:" + d)?.data?.dishes || [];
    days.push({
      date: d,
      day: dayName(d),
      dinner: dn.map((x: string) => ({ dish: x, done: !!m.get(`done:${d}:dn:${x}`) })),
      people,
      guests: list(m, "guest:").filter((g) => g.data?.date === d).map((g) => ({ id: g.id, ...g.data })),
    });
  }
  const wishes = list(m, "wish:").map((w) => ({ id: w.id, ...w.data }))
    .sort((a, b) => (b.level || 1) - (a.level || 1) || (a.t || 0) - (b.t || 0))
    .map(({ t, ...w }) => ({ ...w, when: t ? new Date(t).toISOString().slice(0, 10) : undefined }));
  const recent = list(m, "log:").map((l) => l.data).sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 12)
    .map((l) => ({ when: new Date(l.t).toISOString(), who: l.who, text: l.text }));
  return {
    today: today(),
    people: PEOPLE,
    breakfast_off: ORDER.filter((p) => m.get("bfoff:" + p)?.data?.v),
    days,
    wishes,
    staples: m.get("staples")?.data?.list || [],
    recent_activity: recent,
  };
}

// ---------- 工具 ----------
const S = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required });
const P_DATE = { type: "string", description: "YYYY-MM-DD，或 today / tomorrow（家里时区 America/Los_Angeles）" };
const P_PERSON = { type: "string", enum: Object.keys(PEOPLE), description: "mom=妈妈（做饭的人）, vicky, chen=小陈, dad=爸爸" };
const P_BY = { type: "string", enum: Object.keys(PEOPLE), description: "这次改动算谁做的，默认 vicky。会写进家里动态、按 App 规则发通知" };
const P_NOTE = { type: "string", description: "备注，可选，60 字以内，比如「少辣」「少放粉多点肉」。传空字符串就是去掉备注" };

type Tool = { name: string; description: string; inputSchema: unknown; write?: boolean; run: (h: string, a: any) => Promise<unknown> };
const TOOLS: Tool[] = [
  {
    name: "get_plan",
    description: "看家里的饭：从某天起几天的晚饭（做没做）、每个人早饭点了什么（含备注）、早饭/晚饭各自在不在家、客人；还有大家想吃的菜（含备注）、常买的东西、最近动态。先用这个了解情况。",
    inputSchema: S({ start: P_DATE, days: { type: "integer", minimum: 1, maximum: 14, description: "看几天，默认 7" } }),
    run: async (h, a) => overview(await pullAll(h), a.start ? date(a.start, "start") : today(), Math.min(14, Math.max(1, Number(a.days) || 7))),
  },
  {
    name: "list_dishes",
    description: "列出菜谱库里的菜（名字、早饭/晚饭、分类、有没有写好做法）。可按早晚饭或关键字筛。",
    inputSchema: S({ meal: { type: "string", enum: ["breakfast", "dinner"] }, search: { type: "string", description: "菜名里包含的字" } }),
    run: async (h, a) => {
      const m = await pullAll(h);
      return list(m, "dish:").map((x) => x.data)
        .filter((d) => !a.meal || d.meal === a.meal)
        .filter((d) => !a.search || String(d.name).includes(String(a.search)))
        .sort((x, y) => (x.order ?? 0) - (y.order ?? 0))
        .map((d) => ({ name: d.name, meal: d.meal, cat: d.cat, has_recipe: !!(d.steps && d.steps.length), stock: d.stock }));
    },
  },
  {
    name: "get_dish",
    description: "看一道菜的全部内容：配料、做法、备料。",
    inputSchema: S({ name: { type: "string" } }, ["name"]),
    run: async (h, a) => {
      const m = await pullAll(h);
      const d = m.get("dish:" + dishName(a.name))?.data;
      if (!d) throw new Bad(`菜谱里没有「${a.name}」，可以先用 list_dishes 找`);
      const { photo, ...rest } = d;
      return rest;
    },
  },
  {
    name: "save_dish",
    description: "新加一道菜，或改已有菜的配料/做法/分类。没给的字段保留原样。",
    write: true,
    inputSchema: S({
      name: { type: "string" },
      meal: { type: "string", enum: ["breakfast", "dinner"], description: "新菜必填" },
      cat: { type: "string", enum: CATS, description: "主料分类" },
      ings: { type: "array", items: { type: "string" }, description: "配料，带份量，比如「五花肉 500g」" },
      steps: { type: "array", items: { type: "string" }, description: "做法，一步一条" },
      prep: { type: "string", description: "提前要准备的（泡、腌、解冻）" },
      by: P_BY,
    }, ["name"]),
    run: async (h, a) => {
      const name = dishName(a.name), by = a.by ? person(a.by, "by") : "vicky";
      const m = await pullAll(h);
      const cur = m.get("dish:" + name)?.data;
      if (!cur && !a.meal) throw new Bad("新菜要写 meal（breakfast 或 dinner）");
      if (a.cat && !CATS.includes(a.cat)) throw new Bad("cat 不对");
      const next: any = { ...(cur || { name, ings: [], steps: [], order: -Math.floor(Date.now() / 1000) }) };
      for (const k of ["meal", "cat", "prep"]) if (a[k] !== undefined) next[k] = String(a[k]);
      for (const k of ["ings", "steps"]) if (a[k] !== undefined) {
        if (!Array.isArray(a[k])) throw new Bad(`${k} 要是数组`);
        next[k] = a[k].map((x: unknown) => String(x).trim().slice(0, 500)).filter(Boolean).slice(0, 60);
      }
      if (!next.cat) next.cat = next.meal === "breakfast" ? "staple" : "leafy";
      await push(h, [{ id: "dish:" + name, data: next }], by);
      return { ok: true, created: !cur, dish: { ...next, photo: undefined } };
    },
  },
  {
    name: "delete_dish",
    description: "从菜谱里删掉一道菜（已排进计划的不会动）。",
    write: true,
    inputSchema: S({ name: { type: "string" }, by: P_BY }, ["name"]),
    run: async (h, a) => {
      const name = dishName(a.name), by = a.by ? person(a.by, "by") : "vicky";
      const m = await pullAll(h);
      if (!m.get("dish:" + name)) throw new Bad(`菜谱里没有「${name}」`);
      const ops: any[] = [{ id: "dish:" + name, deleted: true }];
      const meta = m.get("meta:seeded")?.data;
      if (meta) ops.push({ id: "meta:seeded", data: { ...meta, deleted: [...new Set([...(meta.deleted || []), name])] } });
      await push(h, ops, by);
      return { ok: true };
    },
  },
  {
    name: "set_dinner",
    description: "定某天的晚饭（整份替换）。传空数组就是清空。是妈妈定的话家里人会收到通知。",
    write: true,
    inputSchema: S({ date: P_DATE, dishes: { type: "array", items: { type: "string" } }, by: { ...P_BY, description: "默认 mom（晚饭一般是妈妈定）" } }, ["date", "dishes"]),
    run: async (h, a) => {
      const d = date(a.date), list = names(a.dishes), by = a.by ? person(a.by, "by") : "mom";
      const m = await pullAll(h);
      const ops: any[] = [{ id: "dinner:" + d, data: { dishes: list } }];
      // 新菜名自动进菜谱，跟 App 里语音定菜一样
      for (const n of list) if (!m.get("dish:" + n)) ops.push({ id: "dish:" + n, data: { name: n, meal: "dinner", cat: "leafy", ings: [], steps: [], order: -Math.floor(Date.now() / 1000) } });
      ops.push(logOp(by, `定了${dayName(d)}晚饭：${list.join("、") || "（空）"}`));
      await push(h, ops, by);
      return { ok: true, date: d, dinner: list, new_dishes: ops.filter((o) => o.id.startsWith("dish:")).map((o) => o.data.name) };
    },
  },
  {
    name: "set_breakfast",
    description: `给某人点某天的早饭（可以多样），可带一句备注（少辣、蛋煎老一点）。特别选项：「${BF_SKIP}」「${BF_ANY}」。妈妈会收到通知。`,
    write: true,
    inputSchema: S({ date: P_DATE, person: P_PERSON, dishes: { type: "array", items: { type: "string" } }, note: P_NOTE }, ["date", "person", "dishes"]),
    run: async (h, a) => {
      const d = date(a.date), p = person(a.person), list = names(a.dishes);
      if (!list.length) throw new Bad("至少点一样；不吃就写「今天不吃」");
      let note = a.note === undefined ? "" : noteOf(a.note);
      if (a.note === undefined) note = (await pullAll(h)).get(`bf:${d}:${p}`)?.data?.note || ""; // 没传就保留原来的备注
      if (list[0] === BF_SKIP) note = "";
      const data: any = { dish: list[0], dishes: list };
      if (note) data.note = note;
      await push(h, [{ id: `bf:${d}:${p}`, data }, logOp(p, `定了${dayName(d)}早饭：${list.join("、")}${note ? "（" + note + "）" : ""}`)], p);
      return { ok: true, date: d, person: p, breakfast: list, note: note || undefined };
    },
  },
  {
    name: "set_home",
    description: "设某人某天在不在家吃饭。meal 选 breakfast（只改早饭）、dinner（只改晚饭）或 both（默认，两顿都改）。妈妈会收到通知。",
    write: true,
    inputSchema: S({ date: P_DATE, person: P_PERSON, at_home: { type: "boolean" }, meal: { type: "string", enum: ["both", "breakfast", "dinner"] } }, ["date", "person", "at_home"]),
    run: async (h, a) => {
      const d = date(a.date), p = person(a.person), on = !!a.at_home;
      const meal = a.meal === "breakfast" || a.meal === "dinner" ? a.meal : "both";
      const st = homeState(await pullAll(h), d, p);
      if (meal !== "dinner") st.bf = on;
      if (meal !== "breakfast") st.dn = on;
      const word = meal === "breakfast" ? "早饭" + (on ? "在家吃" : "不在家吃") : meal === "dinner" ? "晚饭" + (on ? "在家吃" : "不在家吃") : on ? "在家吃饭" : "不在家吃饭";
      await push(h, [{ id: `home:${d}:${p}`, data: { bf: st.bf, dn: st.dn, v: st.bf || st.dn } }, logOp(p, dayName(d) + word)], p);
      return { ok: true, date: d, person: p, home_breakfast: st.bf, home_dinner: st.dn, now: homeWords(st) };
    },
  },
  {
    name: "add_wish",
    description: "替某人点一道「想吃」的菜给妈妈看。level 1=想吃，2=很想吃，3=超想吃。可带备注（少辣、少放粉多点肉）。",
    write: true,
    inputSchema: S({
      person: P_PERSON, dish: { type: "string" },
      level: { type: "integer", minimum: 1, maximum: 3 },
      meal: { type: "string", enum: ["breakfast", "dinner"], description: "默认 dinner" },
      msg: { type: "string", description: "想对妈妈说的一句话（可选）" },
      note: P_NOTE,
    }, ["person", "dish"]),
    run: async (h, a) => {
      const p = person(a.person), dish = dishName(a.dish), level = Math.min(3, Math.max(1, Number(a.level) || 2));
      const data: any = { person: p, dish, level, t: Date.now() };
      if (a.meal === "breakfast") data.meal = "breakfast";
      if (a.msg) data.msg = String(a.msg).slice(0, 100);
      const note = noteOf(a.note);
      if (note) data.note = note;
      const id = `wish:${Date.now()}-${rnd()}`;
      await push(h, [{ id, data }, logOp(p, `点了想吃：${dish}${note ? "（" + note + "）" : ""}`)], p);
      return { ok: true, id };
    },
  },
  {
    name: "set_wish_note",
    description: "改一条「想吃」的备注（id 从 get_plan 的 wishes 里拿）。传空字符串就是去掉备注。",
    write: true,
    inputSchema: S({ id: { type: "string" }, note: P_NOTE, by: P_BY }, ["id", "note"]),
    run: async (h, a) => {
      const id = String(a.id || "");
      if (!id.startsWith("wish:")) throw new Bad("id 要是 wish: 开头");
      const cur = (await pullAll(h)).get(id)?.data;
      if (!cur) throw new Bad("没有这条想吃");
      const next = { ...cur }, note = noteOf(a.note);
      if (note) next.note = note; else delete next.note;
      await push(h, [{ id, data: next }], a.by ? person(a.by, "by") : cur.person || "vicky");
      return { ok: true, note: note || undefined };
    },
  },
  {
    name: "remove_wish",
    description: "删掉一条「想吃」（id 从 get_plan 的 wishes 里拿）。",
    write: true,
    inputSchema: S({ id: { type: "string" }, by: P_BY }, ["id"]),
    run: async (h, a) => {
      const id = String(a.id || "");
      if (!id.startsWith("wish:")) throw new Bad("id 要是 wish: 开头");
      await push(h, [{ id, deleted: true }], a.by ? person(a.by, "by") : "vicky");
      return { ok: true };
    },
  },
  {
    name: "add_guest",
    description: "某天晚饭加客人。",
    write: true,
    inputSchema: S({ date: P_DATE, label: { type: "string", description: "谁，比如「Lucas一家」" }, count: { type: "integer", minimum: 1, maximum: 30 }, by: P_BY }, ["date", "label"]),
    run: async (h, a) => {
      const d = date(a.date), by = a.by ? person(a.by, "by") : "vicky";
      const id = `guest:${Date.now()}-${rnd()}`;
      await push(h, [{ id, data: { date: d, label: String(a.label).slice(0, 40), count: Math.max(1, Number(a.count) || 1), by } }], by);
      return { ok: true, id };
    },
  },
  {
    name: "remove_guest",
    description: "删掉一条客人（id 从 get_plan 里拿）。",
    write: true,
    inputSchema: S({ id: { type: "string" }, by: P_BY }, ["id"]),
    run: async (h, a) => {
      const id = String(a.id || "");
      if (!id.startsWith("guest:")) throw new Bad("id 要是 guest: 开头");
      await push(h, [{ id, deleted: true }], a.by ? person(a.by, "by") : "vicky");
      return { ok: true };
    },
  },
  {
    name: "update_staples",
    description: "改「常买」清单（买菜页每次都会列出来的东西）。",
    write: true,
    inputSchema: S({ add: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } }, by: P_BY }),
    run: async (h, a) => {
      const m = await pullAll(h);
      const cur: string[] = m.get("staples")?.data?.list || [];
      const rm = new Set(a.remove ? names(a.remove, "remove") : []);
      const next = [...new Set([...cur.filter((x) => !rm.has(x)), ...(a.add ? names(a.add, "add") : [])])];
      await push(h, [{ id: "staples", data: { list: next } }], a.by ? person(a.by, "by") : "vicky");
      return { ok: true, staples: next };
    },
  },
  {
    name: "list_feedback",
    description: "看家里人在 App 里提的反馈（默认只看还没做的）。",
    inputSchema: S({ include_done: { type: "boolean" } }),
    run: async (h, a) => {
      let q = sb.from("mp_feedback").select("id, who, text, created_at, done").eq("household", h).order("id", { ascending: false }).limit(100);
      if (!a.include_done) q = q.eq("done", false);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return data;
    },
  },
  {
    name: "add_feedback",
    description: "记一条 App 反馈（改进想法）。",
    write: true,
    inputSchema: S({ text: { type: "string" }, who: P_PERSON }, ["text"]),
    run: async (h, a) => {
      const text = String(a.text || "").trim().slice(0, 2000);
      if (!text) throw new Bad("要有内容");
      const { data, error } = await sb.from("mp_feedback").insert({ household: h, who: a.who ? person(a.who, "who") : "vicky", text }).select("id").single();
      if (error) throw new Error(error.message);
      return { ok: true, id: data.id };
    },
  },
  {
    name: "set_feedback_done",
    description: "把一条反馈标成做完了（或改回没做）。",
    write: true,
    inputSchema: S({ id: { type: "integer" }, done: { type: "boolean" } }, ["id"]),
    run: async (h, a) => {
      const { data, error } = await sb.from("mp_feedback").update({ done: a.done !== false }).eq("household", h).eq("id", Number(a.id)).select("id");
      if (error) throw new Error(error.message);
      if (!data?.length) throw new Bad("没有这条反馈");
      return { ok: true };
    },
  },
  {
    name: "list_items",
    description: "高级：按前缀直接看原始数据（比如 dinner:、bf:2026-12-05、wish:、log:）。头像和照片的大数据会省略。",
    inputSchema: S({ prefix: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 300 } }, ["prefix"]),
    run: async (h, a) => {
      const m = await pullAll(h);
      return list(m, String(a.prefix || "")).filter((x) => !x.id.startsWith("avatar:"))
        .sort((x, y) => (x.at! < y.at! ? 1 : -1)).slice(0, Number(a.limit) || 100)
        .map((x) => ({ id: x.id, data: x.data, at: x.at, by: x.by }));
    },
  },
  {
    name: "put_item",
    description: "高级：直接写一条原始数据（id 格式见 list_items）。只在上面的工具做不到时用。",
    write: true,
    inputSchema: S({ id: { type: "string" }, data: { type: "object" }, deleted: { type: "boolean" }, by: P_BY }, ["id"]),
    run: async (h, a) => {
      const id = String(a.id || "");
      if (!id || id.length > 200) throw new Bad("id 不对");
      if (/^(avatar|photo|meta):/.test(id)) throw new Bad("头像、照片和 meta 不能用这个改");
      await push(h, [a.deleted ? { id, deleted: true } : { id, data: a.data ?? {} }], a.by ? person(a.by, "by") : "vicky");
      return { ok: true };
    },
  },
];

// ---------- 共享购物清单（方案 A，小管家 #140501、Vicky 批）：Muse 用只限清单的钥匙读写 ----------
// 记录还是 co:*（跟 App 同一份），每条 { name, qty, store, bought, by, from, t }。store 空 = 「未指定」；老记录没有 store 的算 Costco。
// 同名没买的只留一条：再加同名就是改那一条（换店、改数量），不重复加。
const STORE_DEFAULT_OLD = "Costco";
const storeOf = (d: any) => (d && typeof d.store === "string" ? d.store : STORE_DEFAULT_OLD);
const shopRows = (m: Map<string, Item>) =>
  list(m, "co:").map((x) => ({ id: x.id, name: x.data?.name, qty: x.data?.qty || "", store: storeOf(x.data) || "未指定", bought: !!x.data?.bought, from: x.data?.from || "app", at: x.at }));
const SHOP_TOOLS: Tool[] = [
  {
    name: "list_shopping",
    description: "看家里的共享购物清单（App 里「共享购物清单」那一份）。可按商店筛；默认只看还没买的。",
    inputSchema: S({ store: { type: "string", description: "商店名，比如 Costco、Safeway；「未指定」看没写店的" }, include_bought: { type: "boolean" } }),
    run: async (h, a) => {
      const rows = shopRows(await pullAll(h));
      return rows.filter((r) => (a.include_bought || !r.bought) && (!a.store || r.store === String(a.store)));
    },
  },
  {
    name: "add_shopping",
    description: "往共享购物清单加一样。同名还没买的已经有了，就改那一条（换店、改数量），不会重复加。",
    write: true,
    inputSchema: S({ name: { type: "string" }, qty: { type: "string", description: "多少，比如「2 盒」，可选" }, store: { type: "string", description: "哪家店买，可选；不写就是「未指定」" } }, ["name"]),
    run: async (h, a) => {
      const name = String(a.name || "").trim().slice(0, 40);
      if (!name) throw new Bad("name 不能空");
      const store = String(a.store || "").trim().slice(0, 30), qty = String(a.qty || "").trim().slice(0, 20);
      const m = await pullAll(h);
      const same = list(m, "co:").find((x) => x.data?.name === name && !x.data?.bought);
      if (same) {
        const data = { ...same.data, store: a.store !== undefined ? store : storeOf(same.data), ...(qty ? { qty } : {}) };
        await push(h, [{ id: same.id, data }, logOp("muse", "改了购物清单：" + name + (data.store ? "（" + data.store + "）" : ""))], "muse");
        return { ok: true, id: same.id, updated: true };
      }
      const id = `co:${Date.now()}-${rnd()}`;
      await push(h, [{ id, data: { name, qty, store, bought: false, from: "muse", t: Date.now() } }, logOp("muse", "购物清单加了：" + name + (store ? "（" + store + "）" : ""))], "muse");
      return { ok: true, id, updated: false };
    },
  },
  {
    // 隔离测试版 mp-mcp-shoptest 验过了（小管家 #140816），同步到正式版
    name: "import_shopping",
    description: "把 Muse 原来记着的清单一次导进来。重复导入不会新增：同名没买的已有就只更新店和数量。",
    write: true,
    inputSchema: S({ items: { type: "array", items: S({ name: { type: "string" }, qty: { type: "string" }, store: { type: "string" } }, ["name"]) } }, ["items"]),
    run: async (h, a) => {
      const list0 = Array.isArray(a.items) ? a.items.slice(0, 200) : [];
      const m = await pullAll(h), rows = list(m, "co:"), ops: { id: string; data: unknown }[] = [], out = { added: 0, updated: 0, same: 0 };
      for (const x of list0) {
        const name = String(x?.name || "").trim().slice(0, 40); if (!name) continue;
        const qty = String(x?.qty || "").trim().slice(0, 20), store = x?.store === undefined ? undefined : String(x.store).trim().slice(0, 30);
        const same = rows.find((r) => r.data?.name === name && !r.data?.bought);
        if (same) {
          const data = { ...same.data, store: store !== undefined ? store : storeOf(same.data), ...(qty ? { qty } : {}) };
          if (JSON.stringify(data) !== JSON.stringify(same.data)) { ops.push({ id: same.id, data }); same.data = data; out.updated++; } else out.same++;
        } else {
          const it = { id: `co:${Date.now()}-${rnd()}`, data: { name, qty, store: store || "", bought: false, from: "muse", t: Date.now() } };
          ops.push(it); rows.push(it as Item); out.added++;
        }
      }
      if (ops.length) await push(h, [...ops, logOp("muse", `导入了购物清单：新加 ${out.added} 样，改了 ${out.updated} 样`)], "muse");
      return { ok: true, ...out };
    },
  },
  {
    name: "check_shopping",
    description: "把共享购物清单里的一样标成买好了（bought=false 改回没买）。用 id，或者用名字找还没买的那一条。",
    write: true,
    inputSchema: S({ id: { type: "string" }, name: { type: "string" }, bought: { type: "boolean" } }),
    run: async (h, a) => {
      const m = await pullAll(h);
      const want = a.bought !== false;
      const it = a.id ? m.get(String(a.id)) : list(m, "co:").find((x) => x.data?.name === String(a.name || "").trim() && !!x.data?.bought !== want);
      if (!it || !it.id.startsWith("co:")) throw new Bad("清单里没找到这一样");
      await push(h, [{ id: it.id, data: { ...it.data, bought: want } }, logOp("muse", (want ? "买好了：" : "改回没买：") + it.data?.name)], "muse");
      return { ok: true, id: it.id, bought: want };
    },
  },
];
TOOLS.push(...SHOP_TOOLS);
const SHOP_ONLY = new Set(SHOP_TOOLS.map((t) => t.name));

// ---------- MCP ----------
const INSTRUCTIONS = `这是 Vicky 家的「早饭晚饭」App（MealSea）。家里四个人：mom 妈妈（做饭）、vicky、chen 小陈、dad 爸爸。
妈妈定每天晚饭，家里人点自己的早饭（可带备注）、点想吃的（可带备注）、说早饭/晚饭在不在家。改动几秒内同步到每个人手机上，并按 App 规则发通知给相关的人。
先用 get_plan 看情况再改。日期都用家里时区（America/Los_Angeles）。替人改之前确认是本人想要的。`;

async function household(req: Request, url: URL) {
  const auth = req.headers.get("authorization") || "";
  const key = (url.searchParams.get("key") || (auth.toLowerCase().startsWith("bearer ") ? auth.slice(7) : "")).trim();
  if (key.length < 20) return null;
  const { data } = await sb.from("mp_secrets").select("v").eq("k", "mcp:" + key).maybeSingle();
  if (data?.v) return { h: data.v as string, shopOnly: false };
  // 只限购物清单的钥匙：k = "mcp-shop:<密钥>"，只能用 list_shopping / add_shopping / check_shopping
  //   新建：insert into mp_secrets(k, v) values ('mcp-shop:' || encode(extensions.gen_random_bytes(18),'hex'), '<家庭密钥>');
  const { data: s } = await sb.from("mp_secrets").select("v").eq("k", "mcp-shop:" + key).maybeSingle();
  return s?.v ? { h: s.v as string, shopOnly: true } : null;
}

async function handle(auth: { h: string; shopOnly: boolean }, msg: any) {
  const h = auth.h;
  const tools = auth.shopOnly ? TOOLS.filter((t) => SHOP_ONLY.has(t.name)) : TOOLS;
  const id = msg?.id;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  switch (msg?.method) {
    case "initialize":
      return ok({
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mealsea", title: "早饭晚饭 MealSea", version: "1.1.0" },
        instructions: auth.shopOnly ? "这是 Vicky 家 MealSea 的共享购物清单。只能看、加、勾清单；跟家里人手机上的「共享购物清单」是同一份。" : INSTRUCTIONS,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: tools.map((t) => ({
          name: t.name, description: t.description, inputSchema: t.inputSchema,
          annotations: { readOnlyHint: !t.write, destructiveHint: /delete|remove|put_item/.test(t.name), openWorldHint: false },
        })),
      });
    case "tools/call": {
      const t = tools.find((x) => x.name === msg.params?.name);
      if (!t) return err(-32602, "没有这个工具：" + msg.params?.name);
      try {
        const r = await t.run(h, msg.params?.arguments || {});
        return ok({ content: [{ type: "text", text: JSON.stringify(r, null, 1) }], structuredContent: Array.isArray(r) ? { items: r } : r });
      } catch (e) {
        return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      if (id === undefined || id === null) return null; // 通知，不用回
      return err(-32601, "不支持：" + msg?.method);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { ...CORS, Allow: "POST" } });
  if (req.method === "DELETE") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const url = new URL(req.url);
  const h = await household(req, url);
  if (!h) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "密钥不对" } }, 401);
  let body: any;
  try { body = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "bad json" } }, 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handle(h, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const r = await handle(h, body);
  return r ? json(r) : new Response(null, { status: 202, headers: CORS });
});
