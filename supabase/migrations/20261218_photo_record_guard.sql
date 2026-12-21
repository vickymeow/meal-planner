-- 照片记录保护（小管家 #141964、#141986、#141995、#142020，照 Codex #141961、#141985、#141992、#142006）
-- 只在分支上，没在正式库执行；执行前要 Vicky 点头（改同步函数）。
-- 隔离测试先用测试副本：20261218_photo_record_guard_test.sql（mp_push_guard_test，只认测试家庭，不动正式 mp_push）。
--
-- 口子：
--   1. 旧页面认不得只有 path 的照片记录，会写 photo:<菜> = {pending:true} 同步上来，盖掉有效的 {path}；
--   2. 离线时排队的过期写入（旧 src，或者旧 path），重连后会把别人刚换的新图盖回去。
-- 内容版本：每次真正写进 photo:* 的内容，服务器在 data 里打一个 _ver（服务器时间，UTC，微秒）。
--   它跟拉取用的 updated_at 分开：拒写时只刷新 updated_at（让对方拉回），_ver 不变。客户端自带的 _ver 会被服务器覆盖。
-- 规则（客户端走 mp_push）：photo:* 库里现有的没删、path 是非空字符串，新写进来的不是删除 ——
--   · 库里有 _ver：不管带不带 path，只有 base 正好等于库里的 _ver 才写；没 base、对不上（过期 src、过期 path、旧页面）都不覆盖。
--   · 库里还没有 _ver（补字段之前的老记录）：path 非空的写入照常写；path 为空的（旧页面 pending、手动换照片）不覆盖。
--   不覆盖时保留原记录，只刷新 updated_at。删除照常。「有值」看值不看键：path、src 空串或 null 都不算。
-- 服务端（mp-ai 画图、mp-import 导入）写新图走 mp_push_server：只给 service_role，不看 base，照常打 _ver。客户端调不到。
-- 删除也打 _ver（小管家 #142110 ①）：删掉的 photo:* 记录 data 里也有新的 _ver，标记变成 'del:'||_ver，
--   这样「画图期间先加图又删掉」跟「一直没图」分得开。
-- 一批里同一个 id 出现两次：整批拒（小管家 #142107），不去重、不挑一个写——
--   客户端队列按 id 合并过，出现重复说明请求不对，宁可报错让它重推。
-- 物理删除：正式代码里没有任何地方 delete from mp_items（删除都是写 deleted = true），标记不会因为整行消失回到 'none'。

-- true = 这次写入不该覆盖，保留库里的
create or replace function public.mp_photo_keep(item_id text, old_data jsonb, old_deleted boolean,
                                                new_data jsonb, new_deleted boolean, new_base text)
returns boolean language sql immutable as $$
  select item_id like 'photo:%'
     and not old_deleted and coalesce(old_data->>'path', '') <> ''
     and not new_deleted
     and (
       -- path、src 都没值的写入（不是删除）一律不盖有效图，base 相等也不行（小管家 #142077 ②；新版「正在画」走 photojob）
       (coalesce(new_data->>'path', '') = '' and coalesce(new_data->>'src', '') = '')
       or case
            when coalesce(old_data->>'_ver', '') <> '' then new_base is null or new_base is distinct from (old_data->>'_ver')
            else coalesce(new_data->>'path', '') = ''
          end
     );
$$;

-- 写进 photo:* 的内容（包括删除）打上新的 _ver；别的记录原样
create or replace function public.mp_with_ver(item_id text, data jsonb)
returns jsonb language sql volatile as $$
  select case when item_id like 'photo:%' then coalesce(data, '{}'::jsonb) || jsonb_build_object('_ver', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) else data end;
$$;

-- 客户端用：带保护
create or replace function public.mp_push(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mp_households where id = h) then
    raise exception 'unknown household' using errcode = '28000';
  end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 300 or pg_column_size(items) > 2000000 then
    raise exception 'bad payload';
  end if;
  if exists (select 1 from jsonb_array_elements(items) x where x->>'id' is not null
             group by x->>'id' having count(*) > 1) then
    raise exception 'duplicate id in batch';
  end if;
  -- 先把该保留的照片记录找出来、只刷新时间；剩下的照原样写（后写的覆盖先写的）
  with incoming as (
    select x->>'id' as id, coalesce(x->'data', '{}'::jsonb) as data, coalesce((x->>'deleted')::boolean, false) as del,
           left(x->>'by', 40) as by, x->>'base' as base
    from jsonb_array_elements(items) x where x->>'id' is not null
  ), kept as (
    update public.mp_items m set updated_at = clock_timestamp()
    from incoming i
    where m.household = h and m.id = i.id
      and public.mp_photo_keep(m.id, m.data, m.deleted, i.data, i.del, i.base)
    returning m.id
  )
  insert into public.mp_items (household, id, data, deleted, updated_by, updated_at)
  select h, i.id, public.mp_with_ver(i.id, i.data), i.del, i.by, clock_timestamp()
  from incoming i where i.id not in (select id from kept)
  on conflict (household, id) do update
    set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp();
  return json_build_object('ok', true, 'now', clock_timestamp());
end; $$;

-- 照片现在的标记（小管家 #142024、#142066、#142110，照 Codex #142021）：mp-ai 开始画图时记下来，画好写回时比对。三种：
--   'none'：没有这一条，或者没删但 path、src 都没值（旧页面写的 pending 之类）；
--   'del:'||_ver：删了。老的删除记录没有 _ver，记成 'del:legacy'——它只会被新的写入改掉，
--     而新的写入（新图、再删一次）一定带新 _ver，标记一定变，所以 'del:legacy' 不会跟之后任何状态撞上；
--     它也不等于 'none'：没图时开始画、期间加图又删，标记是 'del:<新 _ver>'，跟开始的 'none' 对不上，结果丢掉；
--   有图：它的 _ver；
--   老记录没 _ver：按内容算（'c:' || md5(path|src)），不用 updated_at——mp_push 拒写时会刷新 updated_at，
--   用它的话旧页面推一次 pending，标记就变了，没人换过图 AI 图也会被丢。
create or replace function public.mp_photo_marker_of(found boolean, data jsonb, deleted boolean)
returns text language sql immutable as $$
  select case
    when not coalesce(found, false) then 'none'
    when deleted then 'del:' || coalesce(nullif(data->>'_ver', ''), 'legacy')
    when coalesce(data->>'path', '') = '' and coalesce(data->>'src', '') = '' then 'none'
    else coalesce(nullif(data->>'_ver', ''), 'c:' || md5(coalesce(data->>'path', '') || '|' || coalesce(data->>'src', '')))
  end;
$$;
create or replace function public.mp_photo_marker(h text, item_id text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select public.mp_photo_marker_of(true, m.data, m.deleted) from public.mp_items m where m.household = h and m.id = item_id), 'none');
$$;

-- 服务端用（mp-ai、mp-import，service_role）：不看 base，照常打 _ver（删除也打）。
-- mp-ai 取不到标记或标记为空就不开始画，所以它的写入一定带非空 expect；mp-import 不带 expect（新导入照常写）。
-- 带 expect 的写入（mp-ai 画好的结果）：只有库里这一条现在的标记还等于 expect 才写，比对放在写库那一步：
--   · 库里已有这一条：on conflict do update ... where 标记 = expect（Postgres 在这一步锁住那一行再判断，原子）；
--   · 库里没有（expect = 'none'）：直接 insert；两个结果同时写，后到的那个撞上 on conflict，
--     这时那一行已经有图，标记不再是 'none'，where 不成立，不写（同样原子，不靠事先查空）。
-- 返回 skipped：没写成的 id（标记对不上）。mp-ai 看到就回给手机 stale。
create or replace function public.mp_push_server(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
declare written text[];
begin
  if not exists (select 1 from public.mp_households where id = h) then
    raise exception 'unknown household' using errcode = '28000';
  end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 300 or pg_column_size(items) > 2000000 then
    raise exception 'bad payload';
  end if;
  if exists (select 1 from jsonb_array_elements(items) x where x->>'id' is not null
             group by x->>'id' having count(*) > 1) then
    raise exception 'duplicate id in batch';
  end if;
  with incoming as (
    select x->>'id' as id, coalesce(x->'data', '{}'::jsonb) as data, coalesce((x->>'deleted')::boolean, false) as del,
           left(x->>'by', 40) as by, x->>'expect' as expect
    from jsonb_array_elements(items) x where x->>'id' is not null
  ), ins as (
    insert into public.mp_items as m (household, id, data, deleted, updated_by, updated_at)
    select h, i.id, public.mp_with_ver(i.id, i.data), i.del, i.by, clock_timestamp()
    from incoming i
    -- 库里没有这一条时：expect 必须是 'none'（或者没带 expect）才插
    where i.expect is null or i.expect = 'none'
       or exists (select 1 from public.mp_items e where e.household = h and e.id = i.id)
    on conflict (household, id) do update
      set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp()
      where (select i2.expect from incoming i2 where i2.id = m.id) is null
         or (select i2.expect from incoming i2 where i2.id = m.id) = public.mp_photo_marker_of(true, m.data, m.deleted)
    returning m.id
  )
  select coalesce(array_agg(id), '{}') into written from ins;
  return json_build_object('ok', true, 'now', clock_timestamp(),
    'skipped', coalesce((select json_agg(x->>'id') from jsonb_array_elements(items) x
                         where x->>'id' is not null and not ((x->>'id') = any(written))), '[]'::json));
end; $$;

revoke all on function public.mp_push(text, jsonb) from public;
grant execute on function public.mp_push(text, jsonb) to anon, authenticated;
revoke all on function public.mp_push_server(text, jsonb) from public, anon, authenticated;
grant execute on function public.mp_push_server(text, jsonb) to service_role;
revoke all on function public.mp_photo_marker(text, text) from public, anon, authenticated;
grant execute on function public.mp_photo_marker(text, text) to service_role;
revoke all on function public.mp_photo_marker_of(boolean, jsonb, boolean) from public;
revoke all on function public.mp_photo_keep(text, jsonb, boolean, jsonb, boolean, text) from public;
revoke all on function public.mp_with_ver(text, jsonb) from public;

-- 补 _ver（改正式库里的存量数据，跟同步保护一起问 Vicky，单独执行；说明见 hotfix/README.md「补 _ver」）：
-- 范围：没删、path 是非空字符串、还没有 _ver 的 photo:*。只在 data 里加 _ver，同时推进 updated_at，
-- 让只做增量拉取的老手机也能拿到 _ver（不推进的话它们一直拿不到，手动换照片会一直被挡）。
-- update public.mp_items
--    set data = data || jsonb_build_object('_ver', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
--        updated_at = clock_timestamp()
--  where id like 'photo:%' and not deleted and coalesce(data->>'path', '') <> '' and coalesce(data->>'_ver', '') = '';
