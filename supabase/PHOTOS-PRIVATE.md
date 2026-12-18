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

1. **前端热修上线**：只含「认 `path`、换临时链接」那部分前端，见下面「热修分支」，不带第二批别的东西。上线后用家里链接打开，旧照片照常能看。确认家里几部手机都刷新到新版（`sw.js` 不缓存页面，刷新一下就是新版）。
2. **部署新函数** `mp-ai`、`mp-import`。**开关先不加**，保持暂停：
   - 新菜照、导入、新录音都暂停；
   - 没刷新的旧页面请求生成照片或导入，服务端在动手之前就拦住、回「请刷新页面」；
   - 正式 `mp-import` 没有 debug 例外。
3. **挪旧图、改记录**：对每个家庭：
   - 把 `mp-photos/<家庭密钥>/…` 下每个文件 copy 到 `mp-photos/<家庭目录>/<随机 id>.<原扩展名>`；
   - 用 `mp_push` 把对应的 `photo:*` 记录改成 `{ path: 新路径, ai / from 原样, t }`，去掉 `src`；
   - 核对新文件在、记录改了，App 里能看。旧文件这一步先不删。
   - `mp-tts` 不迁。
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
