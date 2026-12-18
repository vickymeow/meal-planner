// 共享购物清单的「隔离测试版」MCP（小管家 #140768、Codex #140755）：跟正在用的 mp-mcp 分开部署，
// 只连一个测试家庭，不碰家里的数据。验完了再把同样的工具放进正式 mp-mcp（代码已经在 mp-mcp/index.ts 的 SHOP_TOOLS）。
//
// 地址：https://<项目>.supabase.co/functions/v1/mp-mcp-shoptest?key=<测试钥匙>（或 Authorization: Bearer <测试钥匙>）
// 只认两样都对的请求：
//   1. mp_secrets 里 k = 'shoptest-household' 的 v = 测试家庭的 id（不是家里那个）；没有这一行就一律拒绝
//   2. mp_secrets 里 k = "mcp-shoptest:<测试钥匙>"，v 必须等于上面那个测试家庭
// 部署步骤、建测试家庭和钥匙、怎么测：见同目录 README.md。
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
// 测试家庭 id 从库里读（小管家 #140781：连接器设不了函数环境变量）：mp_secrets 里 k = 'shoptest-household' 那一行的 v
async function testHousehold(): Promise<string> {
  const { data } = await sb.from("mp_secrets").select("v").eq("k", "shoptest-household").maybeSingle();
  return String(data?.v || "").trim();
}

type Item = { id: string; data: any; at?: string; by?: string };
class Bad extends Error {}
const rnd = () => Math.random().toString(36).slice(2, 8);
const S = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required });

async function pullAll(h: string): Promise<Item[]> {
  const { data, error } = await sb.rpc("mp_pull", { h, since: null });
  if (error) throw new Error("读不到数据：" + error.message);
  return ((data as any).items || []).filter((it: any) => !it.deleted && String(it.id).startsWith("co:"));
}
async function push(h: string, ops: { id: string; data?: unknown; deleted?: boolean }[]) {
  const { error } = await sb.rpc("mp_push", { h, items: ops.map((o) => ({ ...o, by: "muse" })) });
  if (error) throw new Error("写不进去：" + error.message);
}
const logOp = (text: string) => { const t = Date.now(); return { id: `log:${t}-${rnd()}`, data: { t, who: "muse", text } }; };

// 跟 App 一样的规矩：记录是 co:*，store 空 = 未指定，老记录没有 store 算 Costco；同名没买的只留一条
const storeOf = (d: any) => (d && typeof d.store === "string" ? d.store : "Costco");
const row = (x: Item) => ({ id: x.id, name: x.data?.name, qty: x.data?.qty || "", store: storeOf(x.data) || "未指定", bought: !!x.data?.bought, from: x.data?.from || "app" });

// 加一样（也用于导入）：同名没买的已有 → 改那一条（换店、改数量），不新增
async function upsert(h: string, items: Item[], name: string, qty: string, store: string | undefined, ops: any[]) {
  const same = items.find((x) => x.data?.name === name && !x.data?.bought);
  if (same) {
    const data = { ...same.data, store: store !== undefined ? store : storeOf(same.data), ...(qty ? { qty } : {}) };
    if (JSON.stringify(data) !== JSON.stringify(same.data)) { ops.push({ id: same.id, data }); same.data = data; return "updated"; }
    return "same";
  }
  const it = { id: `co:${Date.now()}-${rnd()}`, data: { name, qty, store: store || "", bought: false, from: "muse", t: Date.now() } };
  ops.push(it); items.push(it);
  return "added";
}
const clean = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);

const TOOLS = [
  {
    name: "list_shopping",
    description: "看共享购物清单（测试家庭）。可按商店筛；默认只看还没买的。",
    inputSchema: S({ store: { type: "string" }, include_bought: { type: "boolean" } }),
    run: async (h: string, a: any) => (await pullAll(h)).map(row).filter((r) => (a.include_bought || !r.bought) && (!a.store || r.store === String(a.store))),
  },
  {
    name: "add_shopping",
    description: "加一样。同名还没买的已经有了，就改那一条（换店、改数量），不会重复加。",
    inputSchema: S({ name: { type: "string" }, qty: { type: "string" }, store: { type: "string" } }, ["name"]),
    run: async (h: string, a: any) => {
      const name = clean(a.name, 40); if (!name) throw new Bad("name 不能空");
      const items = await pullAll(h), ops: any[] = [];
      const r = await upsert(h, items, name, clean(a.qty, 20), a.store === undefined ? undefined : clean(a.store, 30), ops);
      if (ops.length) await push(h, [...ops, logOp((r === "added" ? "购物清单加了：" : "改了购物清单：") + name)]);
      return { ok: true, result: r };
    },
  },
  {
    name: "import_shopping",
    description: "把 Muse 原来记着的清单一次导进来。重复导入不会新增：同名没买的已有就只更新店和数量。",
    inputSchema: S({ items: { type: "array", items: S({ name: { type: "string" }, qty: { type: "string" }, store: { type: "string" } }, ["name"]) } }, ["items"]),
    run: async (h: string, a: any) => {
      const list = Array.isArray(a.items) ? a.items.slice(0, 200) : [];
      const items = await pullAll(h), ops: any[] = [], out = { added: 0, updated: 0, same: 0 };
      for (const x of list) {
        const name = clean(x?.name, 40); if (!name) continue;
        const r = await upsert(h, items, name, clean(x?.qty, 20), x?.store === undefined ? undefined : clean(x.store, 30), ops);
        (out as any)[r]++;
      }
      if (ops.length) await push(h, [...ops, logOp(`导入了购物清单：新加 ${out.added} 样，改了 ${out.updated} 样`)]);
      return { ok: true, ...out };
    },
  },
  {
    name: "check_shopping",
    description: "标成买好了（bought=false 改回没买）。用 id，或者用名字找。",
    inputSchema: S({ id: { type: "string" }, name: { type: "string" }, bought: { type: "boolean" } }),
    run: async (h: string, a: any) => {
      const items = await pullAll(h), want = a.bought !== false;
      const it = a.id ? items.find((x) => x.id === String(a.id)) : items.find((x) => x.data?.name === clean(a.name, 40) && !!x.data?.bought !== want);
      if (!it) throw new Bad("清单里没找到这一样");
      await push(h, [{ id: it.id, data: { ...it.data, bought: want } }, logOp((want ? "买好了：" : "改回没买：") + it.data?.name)]);
      return { ok: true, id: it.id, bought: want };
    },
  },
];

async function household(req: Request, url: URL) {
  const TEST_H = await testHousehold();
  if (TEST_H.length < 10) return null; // 第一道门：库里没设测试家庭就一律拒绝，免得连到家里的数据
  const auth = req.headers.get("authorization") || "";
  const key = (url.searchParams.get("key") || (auth.toLowerCase().startsWith("bearer ") ? auth.slice(7) : "")).trim();
  if (key.length < 20) return null;
  // 第二道门：钥匙对应的家庭必须就是测试家庭
  const { data } = await sb.from("mp_secrets").select("v").eq("k", "mcp-shoptest:" + key).maybeSingle();
  return data?.v === TEST_H ? TEST_H : null;
}

async function handle(h: string, msg: any) {
  const id = msg?.id;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  switch (msg?.method) {
    case "initialize":
      return ok({ protocolVersion: msg.params?.protocolVersion || "2025-06-18", capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mealsea-shoptest", title: "MealSea 购物清单（测试）", version: "0.1.0" },
        instructions: "这是 MealSea 共享购物清单的测试版，只连测试家庭。只能看、加、导入、勾清单。" });
    case "ping": return ok({});
    case "tools/list":
      return ok({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema,
        annotations: { readOnlyHint: t.name === "list_shopping", destructiveHint: false, openWorldHint: false } })) });
    case "tools/call": {
      const t = TOOLS.find((x) => x.name === msg.params?.name);
      if (!t) return err(-32602, "没有这个工具：" + msg.params?.name);
      try {
        const r = await t.run(h, msg.params?.arguments || {});
        return ok({ content: [{ type: "text", text: JSON.stringify(r, null, 1) }], structuredContent: Array.isArray(r) ? { items: r } : r });
      } catch (e) { return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true }); }
    }
    default:
      if (id === undefined || id === null) return null;
      return err(-32601, "不支持：" + msg?.method);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { ...CORS, Allow: "POST" } });
  const url = new URL(req.url);
  const h = await household(req, url);
  if (!h) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "密钥不对，或者没设测试家庭" } }, 401);
  let body: any;
  try { body = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "bad json" } }, 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handle(h, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const r = await handle(h, body);
  return r ? json(r) : new Response(null, { status: 202, headers: CORS });
});
