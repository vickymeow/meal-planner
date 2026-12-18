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

**规则**（小管家 #141964、#141986、#141995、#142020）：服务器给 `photo:*` 的内容打内容版本 `_ver`，跟拉取用的 `updated_at` 分开。库里 `path` 有值（空串、null 不算）时：
- 库里有 `_ver`：不管带不带 `path`，都要 `base` 正好等于当前 `_ver` 才写。没带 `base`（旧页面）、对不上（离线排队的过期 src 或过期 path），一律不覆盖，只刷新 `updated_at`。
- 库里还没 `_ver`（补字段前的老记录）：`path` 非空的照常写，`path` 为空的不覆盖。
- 删除照常，**删除也打 `_ver`**（小管家 #142110 ①）：删掉的 `photo:*` 记录 data 里也带新的 `_ver`。
- **一批里同一个 id 出现两次：整批拒**（小管家 #142107），`mp_push`、`mp_push_server` 和测试副本都一样。不去重，也不挑一条写。
- **物理删除**（小管家 #142107）：正式代码里没有任何地方 `delete from mp_items`，删除都是写 `deleted = true`。所以一条记录不会因为整行消失又变回 `none`。（`mp-notify` 只删推送订阅 `mp_push_subs`；客户端只在本机清掉旧的删除标记，不动库。）
- 服务端（`mp-ai` 画图、`mp-import` 导入）写新图走 `mp_push_server`：只给 `service_role`，不看 `base`，客户端调不到。正式库还没这个函数时，**只有不带 `expect` 的写入**（导入、photojob）才退回 `mp_push`；带 `expect` 的（画图结果）报错，不退回（`mp_push` 不比对标记，退回就等于无条件写）。
- **画图结果迟到**（小管家 #142024、#142110，照 Codex #142021）：
  - `mp-ai` 开始画之前，用 `mp_photo_marker` 记下这道菜照片现在的标记，三种：
    - `none`：没有这一条，或者没删但 `path`、`src` 都没值；
    - `del:<_ver>`：删了。老的删除记录没有 `_ver`，记 `del:legacy`。它只会被新的写入改掉，新的写入一定带新 `_ver`，所以之后任何状态都不会跟它撞上；它也不等于 `none`；
    - 有图：它的 `_ver`（老记录见下面的 `c:`）。
  - **取不到标记、拿到空值，`mp-ai` 就不开始画**，回 503 `marker_failed`。不会带空 `expect` 去写。
  - 画好写回时带 `expect`，`mp_push_server` 在同一条语句里比对（先锁住那一行），标记变了就不写。
  - 所以画图期间有人手动换了图，迟到的结果不会盖掉它。
  - 比对在写库那一步做：`insert … on conflict do update … where 标记 = expect`。原来没图（`none`）时两个结果同时写，后到的撞上已有图，不写。
  - 没写成的 id 在返回值 `skipped` 里，`mp-ai` 看到就回手机 409 `stale`（「画的时候照片已经换过了」）。已经传上去的文件先留着，不删。
  - 老记录没 `_ver` 时，标记按内容算（`c:` + md5(path|src)），不用 `updated_at`。因为 `mp_push` 拒写会刷新 `updated_at`，用它的话标记会被旧页面带着变。
  - 没写成的 id 也放进 409 的返回里（`skipped`）。
  - `pushServer` 只在「函数不存在」（`PGRST202` / could not find the function）时才考虑退回；权限错、参数错照样报错，不悄悄退回。
  - **测试模式**（小管家 #142103 ②、#142105）：`mp-ai/index.ts` 顶上有 `const TEST_MODE = false;`。部署测试副本 `mp-ai-hotfix` 时改成 `true`：
    - 取标记用 `mp_photo_marker_test`，写库用 `mp_push_server_test`（只认测试家庭、只给 `service_role`）；
    - 这两个找不到就报错，**任何情况都不退回** `mp_push`、`mp_push_server`、`mp_photo_marker`，photojob 也一样；
    - 正式 `mp-ai` 必须是 `false`（smoke 查这一行）。
  - **测试函数怎么出**（小管家 #142123）：`TEST_MODE` 是写死的常量，测试副本要单独部署一份代码，正式那份不动：
    1. 在本地临时目录复制一份：`supabase/functions/mp-ai/` → `mp-ai-hotfix/`，`_shared/` 照原样留在旁边（相对路径 `../_shared/write-switch.js` 不变）；
    2. 只在副本里把 `const TEST_MODE = false;` 改成 `true`，别的一个字不改；
    3. 部署这份，函数名 `mp-ai-hotfix`；副本不提交进仓库；
    4. **确认真的开了**：先不建 `mp_push_server_test`，在测试家庭点一次生成，要报错、库里没有新图、函数日志里出现 `missing function mp_push_server_test`。这一步过了，再建测试函数跑后面几项（Codex #142125 的顺序：缺函数 → 并发 → 删除后迟到 → 删后重画）。
  - **正式部署前确认是 false**：
    1. smoke 里「mp-ai：先取标记……正式版 TEST_MODE = false」那条要过；
    2. 部署前再看一眼：`grep -n "const TEST_MODE" supabase/functions/mp-ai/index.ts` 要是 `= false;`；
    3. 部署的目录必须是仓库里的 `supabase/functions/mp-ai`，不是测试用的副本目录。

**前端热修要带上的**：
- `js/store.js` 整份从 batch2 拿：推送时带 `base`，拉取时记 `sat`，支持换成测试副本推送；
- `js/app.js`：`needsPhoto`、`nextAiPhoto` 里的 `photojob`，和 `boot()` 里 `?pushrpc=` 那三行。

**先在测试副本上测，不动正式 `mp_push`**（小管家 #141984）：
1. 执行 `supabase/migrations/20261218_photo_record_guard_test.sql`：
   - 新建 `mp_push_guard_test`（客户端推送）、`mp_push_server_test`、`mp_photo_marker_test`（服务端用，只给 `service_role`），和它们专用的小函数（都带 `_test`，不碰正式版的同名函数）；
   - 只认测试家庭：`mp_secrets` 的 `shoptest-household` 没有或为空，一律拒；
   - 规则跟正式版一模一样（删除打 `_ver`、三种标记、重复 id 整批拒），正式函数不变。
   - 部署 `mp-ai-hotfix`（`TEST_MODE = true`），画图结果迟到那几项在测试家庭里测。
2. 预览打开时加 `?h=<测试家庭>&pushrpc=guardtest`，这部手机就改用测试副本推送；`?pushrpc=off` 换回来。
3. 测三件：
   - 旧页面写的 pending 盖不掉 path（用不带 base 的推送模拟）；
   - 离线排队的过期 src 或过期 path（base 跟库里当前 `_ver` 不相等）重连后盖不回新图，刷新后还是新图；
   - 看着当前图手动换照片照常成功。
   - **真实离线队列**（Codex #142002 ②、小管家 #142004）：
     1. 手机 A 断网，改一张照片（进排队）；
     2. 手机 B 换成新图；
     3. A 恢复网络。分两种都测：一种是直接回到 App；另一种是先关掉 App 再打开，这会先拉取再推送排队那条。
     4. 库里不能被 A 的旧编辑盖掉，A 最后显示 B 的新图。

     按代码看：排队那条的 `base` 在编辑时就定了，`pull` 会跳过还在排队的条目，`sync` 先推后拉，所以能保住编辑时的 `base`。smoke 用「页面里只挡 mp_push」模拟过一次，真机离线和关 App 重开要在这里实测。
   - **精度**：拉取后马上手动换照片要能写。`_ver` 是服务器写进 data 的字符串（微秒），手机原样带回去比较，不经过时间换算。
   - **画图结果迟到**（走 `mp-ai-hotfix`，测试模式）。每项都看三样：返回、库里、刷新后显示：
     - 原来有图：开始画 → 手动换照片 → 放行 → 409 `stale`，库里和刷新后都是手动那张；
     - 原来没图：开始画 → 手动加图 → 放行 → 409 `stale`，库里和刷新后都是手动那张；
     - **原来没图，两个生成同时开始、一起放行**（Codex #142101）：只有一个成功；另一个回 409 `stale`，`skipped` 里是这道菜；刷新后两部手机都是成功那张；
     - **原来没图，生成期间先加图又删掉**（小管家 #142110 ④）：放行 → 409 `stale`，刷新后还是没图；
     - **删了之后重新点生成**（从删除版本开始，期间没人动）：成功写上；
     - **测试函数不存在**：先不建 `mp_push_server_test` 时点生成，要报错，库里不能有新图（证明没退回正式函数）。
   - **一批 id 重复**：同一批推两条同 id 的，整批报错，两条（连同批里别的）都不写。
4. 测完：测试 SQL 建的函数一起删（命令在测试 SQL 末尾，删之前问 Vicky）。

测过了，再由 Vicky 点头执行正式的 `supabase/migrations/20261218_photo_record_guard.sql`。

### 补 _ver（改正式库存量数据，单独问 Vicky）

- **改哪些**：正式库里**所有家庭**没删、`path` 是非空字符串、还没有 `_ver` 的 `photo:*`。每家都要补，是有意的。
- **执行前先数**：先跑下面这句，按家庭分组拿条数，交给小管家去问 Vicky。**输出里只有编号和条数，不出现密钥的任何一段**（小管家 #142103 ①）：

  ```sql
  select '家庭' || dense_rank() over (order by household) as 家庭, count(*) as 条数 from public.mp_items
   where id like 'photo:%' and not deleted and coalesce(data->>'path','') <> '' and coalesce(data->>'_ver','') = ''
   group by household order by 2 desc;
  ```

- **只有 src 的旧图不补**：它们在 PHOTOS-PRIVATE.md 第 3 步挪成 `path`。挪的时候要**用 `mp_push_server` 写**（服务端函数，service_role），写进去会自动打上 `_ver`。不要直接 update 表，也不要用 `mp_push`：`mp_push` 会被保护规则挡住，也打不上服务端的 `_ver`。
- **顺序**：两种顺序都不会留下「有 path 没 _ver」的记录，前提是第 3 步走 `mp_push_server`：
  - 先补 `_ver` 再挪：补的是已有 path 的；挪成 path 的那些，写进去时自动带 `_ver`。
  - 先挪再补：挪的时候就带了 `_ver`；补的那句只会补剩下没 `_ver` 的。
  - 收尾核对：`select count(*) … where path 非空 and _ver 为空` 要是 0。
- **怎么改**：只在 data 里加一个 `_ver`，同时把 `updated_at` 推到现在，这样只做增量拉取的老手机也能拿到 `_ver`。不改别的字段，不删东西。语句在正式 migration 末尾（注释状态）。
- **不执行的后果**：这些老照片记录没有 `_ver`，新页面带不出 `base`，手动换照片（带 src）会一直被挡。带 path 的新图（mp-ai、mp-import 走服务端）不受影响。
- **什么时候执行**：同步保护执行之后、写入开关打开之前。
- **验收**（Codex #142006）：留一台补字段前就同步过的手机，补完只做增量拉取，要能拿到 `_ver`，第一次手动换照片成功。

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
