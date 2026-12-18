// 写入开关（小管家 #141935、#141939，照 Codex #141936）：隐私整改期间，新照片、新录音先暂停写入，
// 等存储改成私有、确认匿名读取被拒、签名能用之后再分别打开。
// 开关存在 mp_secrets：k = 'write:photos' / 'write:tts'，v = 'on' 才算打开。
// 默认关：没有这一行、不是 'on'、读取出错，一律按「暂停」处理。
// 这个文件是纯 JS，正式函数（Deno）和 tests/smoke.mjs（Node）用的是同一份，smoke 测的就是线上的判断。

export const SWITCH_KEYS = { photos: "write:photos", tts: "write:tts" };

// read(k) 返回 mp_secrets 里 k 那一行的 v（没有就 null/undefined），读不到可以 throw
export async function writeOn(kind, read) {
  const k = SWITCH_KEYS[kind];
  if (!k) return false;
  try {
    const v = await read(k);
    return String(v == null ? "" : v).trim() === "on";
  } catch {
    return false;
  }
}

// 三处写入用的拦截：生成照片（photo）、导入（import）走照片开关；朗读缓存没命中、要新生成（tts）走录音开关。
// 返回 null = 放行；否则返回要回给手机的 { status, body }
// 服务端写照片记录（mp-ai 画图、mp-import 导入）：走 mp_push_server（只给 service_role，不看 base，照常打 _ver）。
// 只有「函数不存在」（正式库还没执行 20261218_photo_record_guard.sql：PGRST202 / could not find the function）时才退回 mp_push，
// 行为跟现在一样；权限错、参数错照样报错，不悄悄退回（小管家 #142055 ②）。
export function isMissingFunction(err) {
  if (!err) return false;
  return err.code === "PGRST202" || /could not find the function/i.test(String(err.message || ""));
}
// 返回 { error, skipped }：error 是写库出错；skipped 是因为标记对不上没写成的 id（画图结果迟到）
export async function pushServer(sb, h, items) {
  const r = await sb.rpc("mp_push_server", { h, items });
  if (isMissingFunction(r.error)) {
    const r2 = await sb.rpc("mp_push", { h, items: items.map(({ expect, ...x }) => x) });
    return { error: r2.error || null, skipped: [], fallback: true };
  }
  return { error: r.error || null, skipped: (r.data && Array.isArray(r.data.skipped)) ? r.data.skipped : [] };
}

// 只认这三个任务名（小管家 #141980，照 Codex #141977）；别的任务名一律拒，未知任务默认关
const GATE_KIND = { photo: "photos", import: "photos", tts: "tts" };
export async function writeGate(what, read) {
  const kind = Object.prototype.hasOwnProperty.call(GATE_KIND, what) ? GATE_KIND[what] : null;
  if (kind && (await writeOn(kind, read))) return null;
  return { status: 503, body: { error: "paused", message: kind === "tts" ? "朗读暂停中，过两天再试" : "照片暂停中，过两天再试" } };
}
