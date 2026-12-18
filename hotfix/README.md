# 隐私热修补丁（小管家 #140871）

`privacy-hotfix.patch` 只含照片和录音改私有需要的改动，基于 `origin/main`，不带第二批别的东西：

- `supabase/functions/mp-ai/index.ts`：
  - photodir 家庭目录：`famDir()`，读写 `mp_secrets` 里的 `photodir:<密钥>`，在补丁第一段（`@@ -236`）；
  - `sign` 换临时链接（`@@ -346`）；
  - 新菜照存新路径、记录只存 `path`（`@@ -372`）；
  - **录音（mp-tts）**：朗读缓存走新路径 `<家庭目录>/<内容哈希>.wav`、回临时链接、不再写旧路径（`@@ -390`、`@@ -400` 两段）。
  - `mp-tts` 不是单独的函数，是 `mp-ai` 里的 `task "tts"`，存储桶叫 `mp-tts`。所以录音的改动都在 `mp-ai` 这份 diff 里，没有别的文件。
- `supabase/functions/mp-import/index.ts`：小红书封面存新路径，记录存 `path`。
- **旧页面拦截（小管家 #141898，替掉之前的双写 src）**：
  - 前端请求 `mp-ai`、`mp-import` 都带 `cap: "path"`；
  - 服务端没收到这个标记（旧页面），就不生成照片、不导入、不写记录，回 426 `{ error: "refresh", message: "请刷新页面" }`；
  - 朗读、`sign`、别的任务不拦。
- `js/app.js`：四段改动，外加两处 `cap: "path"`。
  1. 加 `signedSrc` / `flushSign`；
  2. `photoSrc` 认 `path`；
  3. `needsPhoto` 认 `path`；
  4. 小红书导入记 `photoPath`。
- `tests/smoke.mjs`：假的 `sign` 路由。

## ⚠️ 最新（小管家 #141939 写入开关之后）：函数文件整份拿

`mp-ai`、`mp-import` 又加了写入开关和共享文件 `supabase/functions/_shared/write-switch.js`。补丁里的函数那几段**已经过时**。

这三个文件跟 `main` 比，只有隐私整改的改动，所以直接从 `batch2-buy-split` 整份拿；补丁只用来改 `js/app.js` 和 `tests/smoke.mjs`。

## 打补丁的步骤（有权限的会话做）

```sh
git fetch origin
git switch -c privacy-hotfix origin/main
# 函数：整份拿 batch2 上的
git checkout origin/batch2-buy-split -- supabase/functions/mp-ai/index.ts supabase/functions/mp-import/index.ts supabase/functions/_shared/write-switch.js
# 前端和 smoke：打补丁（跳过补丁里过时的函数部分）
git show origin/batch2-buy-split:hotfix/privacy-hotfix.patch > /tmp/p.patch
git apply --3way --whitespace=nowarn --exclude='supabase/*' /tmp/p.patch
node tests/smoke.mjs
```

### 兼容阶段要给现在线上的函数加的计数（PHOTOS-PRIVATE.md 第 1 步，不改写入行为）

`main` 上的 `mp-ai`：在 `if (!KEYS.length) return json({ error: "no_key" }, 503);` 前面加一行：

```ts
console.log(JSON.stringify({ ev: "mp-req", fn: "mp-ai", task: String(body.task || "").slice(0, 20), cap: body.cap === "path", t: new Date().toISOString() }));
```

`main` 上的 `mp-import`：在查完家庭（`if (!home) …`）后面加一行：

```ts
console.log(JSON.stringify({ ev: "mp-req", fn: "mp-import", task: "import", cap: body.cap === "path", t: new Date().toISOString() }));
```

这行不记家庭密钥、不记内容。在 Supabase 函数日志里搜 `"ev":"mp-req"` 看。

### 照片记录保护（PHOTOS-PRIVATE.md 第 0 步）

**规则**（小管家 #141964、#141986、#141995）：服务器给 `photo:*` 的内容打内容版本 `_ver`，跟拉取用的 `updated_at` 分开。库里 `path` 有值（空串、null 不算）时，`path` 没值的写入要看它带的 `base`。
- 没带 `base`（旧页面），或者 `base` 跟当前 `_ver` 不一样（离线排队的过期写入），一律不覆盖，只刷新 `updated_at`。
- `base` 正好等于当前 `_ver` 的主动换图、`path` 有值的写入、删除，照常写。

**前端热修要带上的**：
- `js/store.js` 整份从 batch2 拿：推送时带 `base`，拉取时记 `sat`，支持换成测试副本推送；
- `js/app.js`：`needsPhoto`、`nextAiPhoto` 里的 `photojob`，和 `boot()` 里 `?pushrpc=` 那三行。

**先在测试副本上测，不动正式 `mp_push`**（小管家 #141984）：
1. 执行 `supabase/migrations/20261218_photo_record_guard_test.sql`：新建 `mp_push_guard_test`，只认测试家庭（`mp_secrets` 的 `shoptest-household`），规则跟正式版一模一样。正式 `mp_push` 不变。
2. 预览打开时加 `?h=<测试家庭>&pushrpc=guardtest`，这部手机就改用测试副本推送；`?pushrpc=off` 换回来。
3. 测三件：
   - 旧页面写的 pending 盖不掉 path（用不带 base 的推送模拟）；
   - 离线排队的过期 src（base 早于库里版本）重连后盖不回新 path，刷新后还是新图；
   - 看着当前图手动换照片照常成功。
   - **真实离线队列**（Codex #142002 ②、小管家 #142004）：
     1. 手机 A 断网，改一张照片（进排队）；
     2. 手机 B 换成新图；
     3. A 恢复网络。分两种都测：一种是直接回到 App；另一种是先关掉 App 再打开，这会先拉取再推送排队那条。
     4. 库里不能被 A 的旧编辑盖掉，A 最后显示 B 的新图。

     按代码看：排队那条的 `base` 在编辑时就定了，`pull` 会跳过还在排队的条目，`sync` 先推后拉，所以能保住编辑时的 `base`。smoke 用「页面里只挡 mp_push」模拟过一次，真机离线和关 App 重开要在这里实测。
   - **精度**：拉取后马上手动换照片要能写。`_ver` 是服务器写进 data 的字符串（微秒），手机原样带回去比较，不经过时间换算。
4. 测完：`drop function public.mp_push_guard_test(text, jsonb);`

测过了，再由 Vicky 点头执行正式的 `supabase/migrations/20261218_photo_record_guard.sql`。

### 前端还要手工加两处提示（可选，补丁里没有）

`js/app.js` 里收到 `refresh`、`paused` 两种报错时的提示文字：在 `linkErrText()` 和 `aiDrawPhoto()` 的 toast 里，照 batch2 搜「请刷新页面再试」「暂停中」。

### smoke 里加写入开关的检查

照 batch2 `tests/smoke.mjs` 里搜「写入开关」的那 5 条加。它直接 import `_shared/write-switch.js`，测的就是正式函数用的那份。

然后在 `tests/smoke.mjs` 里 `await browser.close();` 的前面手工加下面这一条检查。它的位置跟 main 的测试结构有关，补丁里没放：

```js
// 私有存储：照片记录只有 path（不含家庭密钥）→ 找 mp-ai 换临时链接再显示
await M.evaluate(() => MPStore.put("photo:番茄炒蛋", { path: "f0123456789abcdef01234567/test.jpg", ai: true, t: Date.now() }));
await M.click("#nav-menu"); await M.waitForTimeout(500);
check("私有存储：path 照片换成临时链接显示", await M.evaluate(() => [...document.querySelectorAll('#menu-list img[data-dish="番茄炒蛋"]')].some((i) => /#f0123456789abcdef01234567\/test\.jpg$/.test(i.src))) && (aiCalls.sign || 0) >= 1);
await M.evaluate(() => MPStore.del("photo:番茄炒蛋"));
```

旧页面拦截那条（小管家 #141898），也在 `tests/smoke.mjs` 里手工加：

1. 在 `mp-ai` 假路由的 `if (b.task === "photo")` 前面加一行：没带 `cap: "path"` 的回 426。
2. 在 `mp-import` 假路由的开头加同样的拦截。
3. 加一条检查：另开一页，不带 cap 直接 POST 生成照片和导入，都拿到 426「请刷新页面」，而且 `photo:*` 记录数不变。

具体写法照 `batch2-buy-split` 上 `tests/smoke.mjs` 里搜「#141898」的那几处。

smoke 全过再 `git push origin privacy-hotfix`。

## 核过的和没核过的

- **两个函数**：补丁就是 `git diff origin/main` 的原样输出，对 main 能直接打上。
- **`js/app.js` 和 `tests/smoke.mjs`**：这几段取自 `batch2-buy-split` 上那次提交（`4eb8942`）的 diff。行号是 batch2 的，打到 main 上会有偏移，`git apply` 一般能自动对上；对不上就照上面四段手工加。
- **没核过的**：我（Mac mini 开发）的常驻只能跑仓库里的 `node tests/smoke.mjs`，切不了 main，也建不了临时目录跑别的检出。所以**这个补丁还没在 main 上实际打过、跑过 smoke**。请打补丁的会话跑一遍，把 smoke 数报在房间。

在 `batch2-buy-split` 上，同样的改动 smoke 是 317/317。
