# mp-mcp-shoptest：共享购物清单的隔离测试

这是 MealSea 共享购物清单的测试版 MCP，用来验证 Muse 接通以后的三件事：

1. Muse 写进来的东西，App 里不用手填就能看到；
2. 重复导入不会新增；
3. 换了店，还是同一条。

它跟正在用的 `mp-mcp` 是两个函数，只连一个**测试家庭**，碰不到家里的数据。代码里写死了两道门：库里 `mp_secrets` 没有 `k = 'shoptest-household'` 这一行就一律拒绝；钥匙对应的家庭不等于这一行的 `v` 也拒绝。

下面的步骤要有 Supabase 权限的会话来做（D 档：建家庭、发钥匙、部署）。命令里的 `<…>` 换成实际值，**这些值都不要贴进房间或 git**。

## 1. 建测试家庭

在 Supabase 的 SQL 编辑器里跑：

```sql
insert into public.mp_households(id) values (encode(extensions.gen_random_bytes(15),'hex')) returning id;
```

记下返回的 id，下面叫 `<测试家庭>`。再把它登记成「测试家庭」（函数从这一行读，不用环境变量）：

```sql
insert into public.mp_secrets(k, v) values ('shoptest-household', '<测试家庭>')
on conflict (k) do update set v = excluded.v;
```

## 2. 发一把只限测试的钥匙

```sql
insert into public.mp_secrets(k, v)
values ('mcp-shoptest:' || encode(extensions.gen_random_bytes(18),'hex'), '<测试家庭>')
returning k;
```

返回的 `k` 去掉前面的 `mcp-shoptest:`，剩下的就是 `<测试钥匙>`。

## 3. 部署

```sh
supabase functions deploy mp-mcp-shoptest --no-verify-jwt
```

用 Supabase 连接器部署也行，记得关掉 verify_jwt。不用设任何环境变量。钥匙由函数自己验，跟 `mp-mcp` 一样。正在用的 `mp-mcp` 不用重新部署，也不受影响。

## 4. 用一条模拟商品测

下面的 `URL` 是 `https://<项目>.supabase.co/functions/v1/mp-mcp-shoptest?key=<测试钥匙>`。

```sh
# 看有哪些工具（应该只有 list / add / import / check 四个）
curl -s "$URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# ① 模拟 Muse 导入一条（不用手填）
curl -s "$URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"import_shopping","arguments":{"items":[{"name":"测试纸巾","qty":"1 提","store":"Costco"}]}}}'
#   期望：added 1

# ② 同样再导一次
#   期望：added 0、same 1（没有新增）

# ③ 换店
curl -s "$URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"add_shopping","arguments":{"name":"测试纸巾","store":"Safeway"}}}'
#   期望：result "updated"

# 看清单
curl -s "$URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_shopping","arguments":{}}}'
#   期望：只有一条「测试纸巾」，store 是 Safeway
```

然后用测试家庭的链接打开 App 看界面：用预览地址加 `?h=<测试家庭>&me=mom`，进「买菜」。期望：

- 「Safeway」下面有一条「测试纸巾 1 提」，写着「Muse 加的」；
- 不用手填；
- 没有第二条。

再用错的钥匙、或者正式家庭的钥匙试一次，应该都返回 401。

## 5. 测完收尾

```sql
delete from public.mp_secrets where k like 'mcp-shoptest:%' or k = 'shoptest-household';
```

函数可以留着，没钥匙谁也用不了；也可以在 Supabase 控制台删掉。测试家庭的数据跟家里的分开，留着不碍事。

## 接通正式的

测完没问题，正式的同一套工具已经写在 `mp-mcp/index.ts` 的 `SHOP_TOOLS` 里（list / add / check；钥匙前缀 `mcp-shop:`）。导入工具 `import_shopping` 等测试版验过，再同步过去。
