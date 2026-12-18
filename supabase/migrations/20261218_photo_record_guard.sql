-- 照片记录保护（小管家 #141964、#141986，照 Codex #141961、#141985）——只在分支上，没在正式库执行；执行前要 Vicky 点头（改同步函数）。
-- 隔离测试先用测试副本：20261218_photo_record_guard_test.sql（mp_push_guard_test，只认测试家庭，不动正式 mp_push）。
--
-- 两个口子：
--   1. 旧页面认不得只有 path 的照片记录，会写 photo:<菜> = {pending:true} 同步上来，盖掉有效的 {path}；
--   2. 旧页面离线时排队的「过期 src」，重连后会把新 path 盖回旧公开地址。
-- 内容版本（小管家 #141995，照 Codex #141992）：每次真正写进 photo:* 的内容，服务器在 data 里打一个 _ver（服务器时间）。
--   它跟拉取用的 updated_at 分开：拒写时只刷新 updated_at（让对方拉回），_ver 不变，所以原来看着这一版的新页面照样能换图。
-- 规则：photo:* 库里现有的没删、path 有值（不是空串、不是 null）；新写进来的没删、path 没值 ——
--   只有写入带的 base 正好等于库里当前的 _ver，才算看着当前图做的主动换图（比如手动换照片），照常写；
--   没带 base（旧页面：pending、failed、手动换照片都会被挡，过渡期可以接受）、base 跟当前 _ver 不一样（离线排队的过期写入），
--   一律不覆盖，保留原记录，刷新 updated_at。
--   path 有值的写入（新版换图）、删除，照常写。
-- 「有值」看值不看键：src、path 是空串或 null 都不算。

-- true = 这次写入不该覆盖，保留库里的
create or replace function public.mp_photo_keep(item_id text, old_data jsonb, old_deleted boolean,
                                                new_data jsonb, new_deleted boolean, new_base text)
returns boolean language sql immutable as $$
  select item_id like 'photo:%'
     and not old_deleted and coalesce(old_data->>'path', '') <> ''
     and not new_deleted and coalesce(new_data->>'path', '') = ''
     and (new_base is null or new_base = '' or new_base is distinct from (old_data->>'_ver'));
$$;

-- 写进 photo:* 的内容打上新的 _ver；别的记录原样
create or replace function public.mp_with_ver(item_id text, data jsonb)
returns jsonb language sql volatile as $$
  select case when item_id like 'photo:%' then coalesce(data, '{}'::jsonb) || jsonb_build_object('_ver', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) else data end;
$$;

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

revoke all on function public.mp_push(text, jsonb) from public;
grant execute on function public.mp_push(text, jsonb) to anon, authenticated;
revoke all on function public.mp_photo_keep(text, jsonb, boolean, jsonb, boolean, text) from public;
revoke all on function public.mp_with_ver(text, jsonb) from public;
-- 已经有的有效照片记录还没有 _ver：新前端带不出 base，第一次换图带 path 的照常写（新版换图都带 path）；
-- 手动换照片（带 src）在补上 _ver 之前会被挡。需要的话执行下面这句给现有记录补 _ver（只加字段，不改别的）：
-- update public.mp_items set data = data || jsonb_build_object('_ver', to_char(updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
--   where id like 'photo:%' and not deleted and coalesce(data->>'path','') <> '' and not (data ? '_ver');
