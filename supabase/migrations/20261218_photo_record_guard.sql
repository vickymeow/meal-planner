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

-- true = 这次写入不该覆盖，保留库里的
create or replace function public.mp_photo_keep(item_id text, old_data jsonb, old_deleted boolean,
                                                new_data jsonb, new_deleted boolean, new_base text)
returns boolean language sql immutable as $$
  select item_id like 'photo:%'
     and not old_deleted and coalesce(old_data->>'path', '') <> ''
     and not new_deleted
     and case
           when coalesce(old_data->>'_ver', '') <> '' then new_base is null or new_base is distinct from (old_data->>'_ver')
           else coalesce(new_data->>'path', '') = ''
         end;
$$;

-- 写进 photo:* 的内容打上新的 _ver；别的记录原样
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
  select h, i.id, case when i.del then i.data else public.mp_with_ver(i.id, i.data) end, i.del, i.by, clock_timestamp()
  from incoming i where i.id not in (select id from kept)
  on conflict (household, id) do update
    set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp();
  return json_build_object('ok', true, 'now', clock_timestamp());
end; $$;

-- 照片现在的标记（小管家 #142024，照 Codex #142021）：mp-ai 开始画图时记下来，画好写回时比对。
--   没图（没有这一条、删了、path 和 src 都没值）= 'none'；有图 = 它的 _ver，老记录没 _ver 就用 'at:' || updated_at。
create or replace function public.mp_photo_marker_of(found boolean, data jsonb, deleted boolean, updated_at timestamptz)
returns text language sql immutable as $$
  select case
    when not coalesce(found, false) or deleted or (coalesce(data->>'path', '') = '' and coalesce(data->>'src', '') = '') then 'none'
    else coalesce(nullif(data->>'_ver', ''), 'at:' || to_char(updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
  end;
$$;
create or replace function public.mp_photo_marker(h text, item_id text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select public.mp_photo_marker_of(true, m.data, m.deleted, m.updated_at) from public.mp_items m where m.household = h and m.id = item_id), 'none');
$$;

-- 服务端用（mp-ai、mp-import，service_role）：不看 base，照常打 _ver。
-- 带 expect 的写入（mp-ai 画好的结果）：只有库里这一条现在的标记还等于 expect 才写；
--   画图期间有人手动换了图、或者别的结果先写了，标记就变了，这次不写（原子判断，在同一条语句里）。
create or replace function public.mp_push_server(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mp_households where id = h) then
    raise exception 'unknown household' using errcode = '28000';
  end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 300 or pg_column_size(items) > 2000000 then
    raise exception 'bad payload';
  end if;
  -- 先锁住这次要写的已有行，再比对标记，避免比完到写之间被别人改
  perform 1 from public.mp_items m
    where m.household = h and m.id in (select x->>'id' from jsonb_array_elements(items) x where x ? 'expect')
    for update;
  with incoming as (
    select x->>'id' as id, coalesce(x->'data', '{}'::jsonb) as data, coalesce((x->>'deleted')::boolean, false) as del,
           left(x->>'by', 40) as by, x->>'expect' as expect
    from jsonb_array_elements(items) x where x->>'id' is not null
  ), ok as (
    select i.* from incoming i
    left join public.mp_items m on m.household = h and m.id = i.id
    where i.expect is null or i.expect = public.mp_photo_marker_of(m.id is not null, m.data, m.deleted, m.updated_at)
  )
  insert into public.mp_items (household, id, data, deleted, updated_by, updated_at)
  select h, o.id, case when o.del then o.data else public.mp_with_ver(o.id, o.data) end, o.del, o.by, clock_timestamp()
  from ok o
  on conflict (household, id) do update
    set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp();
  return json_build_object('ok', true, 'now', clock_timestamp());
end; $$;

revoke all on function public.mp_push(text, jsonb) from public;
grant execute on function public.mp_push(text, jsonb) to anon, authenticated;
revoke all on function public.mp_push_server(text, jsonb) from public, anon, authenticated;
grant execute on function public.mp_push_server(text, jsonb) to service_role;
revoke all on function public.mp_photo_marker(text, text) from public, anon, authenticated;
grant execute on function public.mp_photo_marker(text, text) to service_role;
revoke all on function public.mp_photo_marker_of(boolean, jsonb, boolean, timestamptz) from public;
revoke all on function public.mp_photo_keep(text, jsonb, boolean, jsonb, boolean, text) from public;
revoke all on function public.mp_with_ver(text, jsonb) from public;

-- 补 _ver（改正式库里的存量数据，跟同步保护一起问 Vicky，单独执行；说明见 hotfix/README.md「补 _ver」）：
-- 范围：没删、path 是非空字符串、还没有 _ver 的 photo:*。只在 data 里加 _ver，同时推进 updated_at，
-- 让只做增量拉取的老手机也能拿到 _ver（不推进的话它们一直拿不到，手动换照片会一直被挡）。
-- update public.mp_items
--    set data = data || jsonb_build_object('_ver', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
--        updated_at = clock_timestamp()
--  where id like 'photo:%' and not deleted and coalesce(data->>'path', '') <> '' and coalesce(data->>'_ver', '') = '';
