// 挪旧图（PHOTOS-PRIVATE.md 第 3 步）用到的纯函数：不联网，tests/smoke.mjs 直接测这一份。

// 旧函数存的公开地址：<SUPABASE_URL>/storage/v1/object/public/mp-photos/<家庭密钥>/<文件>
// 返回桶里的路径（"<家庭密钥>/<文件>"）；不是本家旧目录下的，返回 null 并说明为什么
export function oldPathOf(src, supabaseUrl, h) {
  if (typeof src !== "string" || !src) return { path: null, why: "empty" };
  if (src.startsWith("data:")) return { path: null, why: "inline" }; // 手机拍的、存在记录里的，不在桶里
  const base = String(supabaseUrl || "").replace(/\/+$/, "") + "/storage/v1/object/public/mp-photos/";
  if (!src.startsWith(base)) return { path: null, why: "external" }; // 外面的链接（比如小红书原图），不归我们管
  let rest = src.slice(base.length).split(/[?#]/)[0];
  try { rest = decodeURIComponent(rest); } catch { return { path: null, why: "bad" }; }
  if (!rest.startsWith(h + "/") || rest.length <= h.length + 1 || rest.includes("..")) return { path: null, why: "other" }; // 不在本家旧目录
  return { path: rest, why: "" };
}

// 新路径：<家庭目录>/<随机 id>.<原扩展名>
export function newPathFor(oldPath, dir, uuid) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(oldPath || "");
  return dir + "/" + uuid + (m ? "." + m[1].toLowerCase() : ".jpg");
}

// 新记录：只留 path、ai / from（原样）、t；去掉 src，也不带旧的 _ver、pending、failed
export function newRecord(old, newPath, now) {
  const d = { path: newPath, t: now };
  if (old && old.ai !== undefined) d.ai = old.ai;
  if (old && old.from !== undefined) d.from = old.from;
  return d;
}

// 退回时写回去的内容：原来的记录去掉服务器打的 _ver（写回时会重新打）
export function restoreRecord(oldData) {
  const d = Object.assign({}, oldData || {});
  delete d._ver;
  return d;
}

// 这一条要不要挪：没删、没 path、src 指向本家旧目录
export function planItem(item, supabaseUrl, h) {
  const d = (item && item.data) || {};
  const has = (v) => v !== undefined && v !== null && String(v) !== "";
  if (has(d.path)) return { action: "skip", why: "has-path" };
  const o = oldPathOf(d.src, supabaseUrl, h);
  if (!o.path) return { action: "skip", why: o.why };
  return { action: "move", oldPath: o.path };
}
