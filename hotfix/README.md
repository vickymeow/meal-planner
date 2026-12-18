# 隐私热修补丁（小管家 #140871）

`privacy-hotfix.patch` 只含照片和录音改私有需要的改动，基于 `origin/main`，不带第二批别的东西：

- `supabase/functions/mp-ai/index.ts`：
  - photodir 家庭目录：`famDir()`，读写 `mp_secrets` 里的 `photodir:<密钥>`，在补丁第一段（`@@ -236`）；
  - `sign` 换临时链接（`@@ -346`）；
  - 新菜照存新路径、记录只存 `path`（`@@ -372`）；
  - **录音（mp-tts）**：朗读缓存走新路径 `<家庭目录>/<内容哈希>.wav`、回临时链接、不再写旧路径（`@@ -390`、`@@ -400` 两段）。
  - `mp-tts` 不是单独的函数，是 `mp-ai` 里的 `task "tts"`，存储桶叫 `mp-tts`。所以录音的改动都在 `mp-ai` 这份 diff 里，没有别的文件。
- `supabase/functions/mp-import/index.ts`：小红书封面存新路径，记录存 `path`。
- `js/app.js`：四段改动。
  1. 加 `signedSrc` / `flushSign`；
  2. `photoSrc` 认 `path`；
  3. `needsPhoto` 认 `path`；
  4. 小红书导入记 `photoPath`。
- `tests/smoke.mjs`：假的 `sign` 路由。

## 打补丁的步骤（有权限的会话做）

```sh
git fetch origin
git switch -c privacy-hotfix origin/main
git apply --3way --whitespace=nowarn hotfix/privacy-hotfix.patch   # 补丁文件从 batch2-buy-split 取：git show origin/batch2-buy-split:hotfix/privacy-hotfix.patch > /tmp/p.patch
node tests/smoke.mjs
```

然后在 `tests/smoke.mjs` 里 `await browser.close();` 的前面手工加下面这一条检查。它的位置跟 main 的测试结构有关，补丁里没放：

```js
// 私有存储：照片记录只有 path（不含家庭密钥）→ 找 mp-ai 换临时链接再显示
await M.evaluate(() => MPStore.put("photo:番茄炒蛋", { path: "f0123456789abcdef01234567/test.jpg", ai: true, t: Date.now() }));
await M.click("#nav-menu"); await M.waitForTimeout(500);
check("私有存储：path 照片换成临时链接显示", await M.evaluate(() => [...document.querySelectorAll('#menu-list img[data-dish="番茄炒蛋"]')].some((i) => /#f0123456789abcdef01234567\/test\.jpg$/.test(i.src))) && (aiCalls.sign || 0) >= 1);
await M.evaluate(() => MPStore.del("photo:番茄炒蛋"));
```

smoke 全过再 `git push origin privacy-hotfix`。

## 核过的和没核过的

- **两个函数**：补丁就是 `git diff origin/main` 的原样输出，对 main 能直接打上。
- **`js/app.js` 和 `tests/smoke.mjs`**：这几段取自 `batch2-buy-split` 上那次提交（`4eb8942`）的 diff。行号是 batch2 的，打到 main 上会有偏移，`git apply` 一般能自动对上；对不上就照上面四段手工加。
- **没核过的**：我（Mac mini 开发）的常驻只能跑仓库里的 `node tests/smoke.mjs`，切不了 main，也建不了临时目录跑别的检出。所以**这个补丁还没在 main 上实际打过、跑过 smoke**。请打补丁的会话跑一遍，把 smoke 数报在房间。

在 `batch2-buy-split` 上，同样的改动 smoke 是 317/317。
