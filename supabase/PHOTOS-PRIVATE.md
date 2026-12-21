# 照片和录音存储改私有（隐私整改，Vicky 已批 ①②③④ 和 mp-tts）

## 为什么要改

`mp-photos`（菜照）和 `mp-tts`（读给妈妈听的录音缓存）都是公开桶，旧文件的路径是 `<家庭密钥>/xxx`。链接一转出去，别人不光能看内容，还能拿到家庭密钥。

**这件不等第二批，要单独先上线（小管家 #140829）。**

## 代码改了什么

1. **家庭目录**：每家一个跟密钥无关的随机 id，存在 `mp_secrets` 里，`k = 'photodir:<家庭密钥>'`，第一次用时自动建（`mp-ai`、`mp-import` 同一套）。存储路径里只放它，不放密钥。
   - 换密钥时把这一行改到新密钥名下：新钥能签旧图；旧钥名下没有这一行、也不在 `mp_households` 里了，就签不了。
2. **`mp-ai`**：
   - 新菜照存到 `<家庭目录>/<随机 id>.jpg`，`photo:*` 记录里只存 `path`；
   - 新任务 `sign`：只给本家目录下的文件签 6 小时的临时链接，别家的、旧路径（带密钥的）一律不签；
   - 朗读缓存存到 `mp-tts/<家庭目录>/<内容哈希>.wav`，回给手机的是临时链接。**不再往旧路径写**，旧的朗读缓存不迁，以后按需重新生成。
3. **`mp-import`**：小红书封面同样存新路径、记 `path`，回给手机临时链接。
4. **前端**：记录里有 `path` 的，先找 `mp-ai` 的 `sign` 换临时链接再显示；拿到之前先用自带照片。只有 `src` 的旧记录照旧能显示，直到迁移完。

## 执行顺序（一步做完、核对了再下一步）

> **注意：线上 App 还是旧版。** 要是先把存储改私有，旧版前端会全打不开照片。所以一定先上前端热修，再改私有。

> **写入开关（小管家 #141935、#141939）：** 新函数里照片、录音各有一个开关，存在 `mp_secrets`：`write:photos`、`write:tts`，`v = 'on'` 才打开。
> - **默认关**。没有这一行、不是 `on`、读出错，都按暂停处理。
> - 关着的时候：生成照片、导入、朗读缓存没命中的新录音，一律回「暂停中」，不写文件、不写记录。已经存过的朗读照常能放。
> - 这样第 2 步到第 5 步之间桶还是公开的，也不会有新文件放进公开桶。
> - 判断逻辑在 `supabase/functions/_shared/write-switch.js`，smoke 直接测这一份。

0. **先上照片记录保护（改同步函数，要 Vicky 点头）**：执行 `supabase/migrations/20261218_photo_record_guard.sql`。
   - 先在测试副本 `mp_push_guard_test` 上测（`20261218_photo_record_guard_test.sql`，只认测试家庭，不动正式的），步骤见 `hotfix/README.md`。
   - 内容版本：服务器每次真正写进 `photo:*` 的内容，都在 data 里打一个 `_ver`。它跟拉取用的 `updated_at` 分开，拒写时只刷新 `updated_at`、不动 `_ver`。
   - 规则：库里 `path` 有值（看值不看键，空串、null 不算）的 `photo:*`，`path` 没值的写入只有带的 `base` 正好等于库里当前的 `_ver`，才算主动换图，照常写。
   - 下面几种都不覆盖，保留原记录，并刷新时间让那部手机拉回有效记录：
     - 旧页面写的 `pending` / `failed`（没带 `base`）；
     - 离线时排队的过期 `src`（`base` 跟当前 `_ver` 不一样）；
     - `path`、`src` 是空串或 null 的写入。
   - 现有照片记录还没有 `_ver`：在补上之前，新页面手动换照片（带 src）也会被挡；带 path 的换图不受影响。正式 migration 末尾有一句补 `_ver` 的 SQL（只加字段），要不要执行一起问 Vicky。
   - 带 `path` 的新版换图、删除，照样能写。
   - 旧页面在这期间手动换照片也会被挡（它不带 `base`），刷新成新版再换就行。
   - 新版前端和 `mp-ai` 把「正在画 / 画失败」记在单独的 `photojob:<菜>`，不再写进 `photo:<菜>`。
   - 不先上这一步，只要还有一个旧页面开着，新图的记录就会被它冲掉（测试家庭里复现过，#141960）。
1. **兼容阶段：前端热修上线 + 脱敏计数（小管家 #141949，照 Codex）**：
   - 前端热修只含「认 `path`、换临时链接」那部分，见下面「热修分支」，不带第二批别的东西。上线后用家里链接打开，旧照片照常能看。
   - 同时给**现在线上的** `mp-ai`、`mp-import` 各加一行计数（只记类别、带没带 `cap`、时间，**不改写入行为**），写法见 `hotfix/README.md`。确认日志里能看到 `"ev":"mp-req"`，再开始算。
   - **主要靠 Vicky**：在家里群说一声「刷新一下 App」，她确认过家里几部手机都刷新了。`sw.js` 不缓存页面，刷新一下就是新版。
   - **辅助信号**：日志里连续 **3 天**没有 `"cap":false` 的请求（家里天天用，3 天够覆盖每个人至少打开一次）。
2. **部署新函数** `mp-ai`、`mp-import`（切写入）。新函数也带同一行计数，切换后旧请求拦截照样保留。**开关先不加**，保持暂停：
   - 新菜照、导入、新录音都暂停；
   - 没刷新的旧页面请求生成照片或导入，服务端在动手之前就拦住、回「请刷新页面」；
   - 正式 `mp-import` 没有 debug 例外。
3. **挪旧图、改记录**：用脚本 `supabase/scripts/migrate-photos.mjs`（小管家 #149612）。它对每个家庭：
   - 把 `photo:*` 记录指向的 `mp-photos/<家庭密钥>/…` 文件 copy 到 `mp-photos/<家庭目录>/<随机 id>.<原扩展名>`（家庭目录跟 `mp-ai` 同一套，没有就建）；
   - 核对新文件在、大小跟原文件一样；
   - 用 `mp_push_server` 把记录改成 `{ path: 新路径, ai / from 原样, t }`，去掉 `src`，写进去自动带 `_ver`。带 `expect`：期间有人换过图就不写，算「跳过」；
   - 手机拍的（`data:` 开头，存在记录里）、外面的链接、已有 `path` 的不动。旧文件这一步不删。`mp-tts` 不迁。
   - 前提：第 0 步的 SQL 已经执行（要用 `mp_push_server`、`mp_photo_marker`）。在第 2 步新函数部署之后、第 4 步改私有之前跑。

   **怎么跑**（Node 18+，仓库根目录，环境变量 `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`；输出只有「家庭N」和条数）：
   1. **测试家庭演练**：`node supabase/scripts/migrate-photos.mjs --only-test`，只看不动。
   2. **测试家庭造一条再挪**：`node supabase/scripts/migrate-photos.mjs --only-test --seed-test --apply --log ~/mealsea-migrate-test.json`。它先在测试家庭的旧路径放一张 1×1 样图、写 `photo:迁移测试`（旧函数的样子，带 `src`），再挪。
      - 核对：记录变成只有 `path`；新文件在 `<家庭目录>/` 下；用测试家庭链接打开 App 能看到（要新函数已部署，靠 `sign`）。
   3. **测试家庭退回**：`node supabase/scripts/migrate-photos.mjs --rollback ~/mealsea-migrate-test.json --apply`，核对记录回到 `src`，再挪一次。
   4. **全部家庭演练**：不带 `--only-test`、不带 `--apply`，看每家要挪几条，交给小管家。
   5. **全部家庭执行**：`--apply --log ~/mealsea-migrate.json`。看「挪好 / 跳过 / 失败」三个数；有失败的可以重跑（已经有 `path` 的会跳过）。
   - 日志文件里有家庭密钥和原地址：只放本机（权限 600），不进仓库、不发房间。第 8 步删旧文件之前，它是退回的唯一依据。
   - 重跑时，中途 copy 好但记录没写成的那份新文件会留在家庭目录里，没人用，不影响；第 8 步前可以核对。
4. **改私有**：

   ```sql
   update storage.buckets set public = false where id in ('mp-photos', 'mp-tts');
   ```

   改完再用家里链接看一遍照片、点一次朗读（已有的录音）。
5. **分别打开写入开关**：两个桶各自确认之后，才打开各自的开关。
   - **照片**：先确认 `mp-photos` 匿名读取被拒（不带签名的地址打不开），签名链接能打开。再执行：

     ```sql
     insert into mp_secrets(k, v) values ('write:photos', 'on') on conflict (k) do update set v = excluded.v;
     ```

   - **录音**：先确认 `mp-tts` 匿名读取被拒、签名链接能播放。再执行：

     ```sql
     insert into mp_secrets(k, v) values ('write:tts', 'on') on conflict (k) do update set v = excluded.v;
     ```

   - 打开后各试一次：画一张菜照、导入一条、读一句没读过的话，都能用。
   - 出问题要停：把对应那一行改成 `off`，或者删掉。
6. **换家庭密钥（④）**：新密钥 = 新的 `mp_households.id`。
   - `mp_items`、`mp_secrets` 里指向旧 id 的（agent 钥匙、`photodir:` 那一行）都改到新 id；
   - 删掉旧 id 那一行；
   - 家里人换新链接。**新链接不发房间。**
7. **验收三条（Codex #140819；在隔离环境用测试家庭和样图做，不贴真实链接）**：
   1. 换钥后，新钥打开 App 能看到换钥前存的照片（新钥能签旧图）；
   2. 旧钥再调 `mp-ai` 的 `sign` 拿不到任何链接（返回 403 或空的 `urls`）；
   3. 换钥前签出的临时链接，6 小时后打不开。可以把 `SIGN_TTL` 临时调成 60 秒，在测试函数上核。

   另外核：拿 A 家的钥签 B 家的路径，拿不到；旧的公开链接，改私有后打不开。

   smoke 里能测的已经测了：前端只认 `path`、换临时链接显示；假的 `sign` 只签本家目录。以上三条要真存储，只能在隔离环境测。
8. **⚠️ 删旧文件：等 Vicky 再点一次头（小管家 #140817）。** 删的是 `mp-photos`、`mp-tts` 里以 `<旧家庭密钥>/` 开头的文件。删了找不回来，先核对第 3 步的新路径都在。

## 热修分支

我（Mac mini 开发）的权限只能推 `batch2-buy-split`，不能新建、推送别的分支。所以热修分支要有权限的会话从 `main` 拉。拉法见房间里的说明，要带的改动：

- `supabase/functions/mp-ai/index.ts`、`supabase/functions/mp-import/index.ts`、`supabase/functions/_shared/write-switch.js`：直接用 `batch2-buy-split` 上的版本（这几个文件第二批没改别的）。
- `js/app.js`（`main` 上那版），只加四处：
  1. `photoSrc()` 前面加 `signed / signWant / signedSrc() / flushSign()`；
  2. `photoSrc()` 开头认 `p.path`；
  3. `needsPhoto()` 认 `p.path`；
  4. 小红书导入时 `r.photoPath` 存成 `{ path }`。

  这四段在 `batch2-buy-split` 的 `js/app.js` 里搜 `signedSrc`、`p.path`、`photoPath` 就能找到，原样搬过去。
- `tests/smoke.mjs`：搬假的 `sign` 路由和「path 照片换成临时链接显示」那一条。
