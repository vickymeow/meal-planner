-- 照片记录保护（小管家 #141964、#141986，照 Codex #141961、#141985）——只在分支上，没在正式库执行；执行前要 Vicky 点头（改同步函数）。
-- 隔离测试先用测试副本：20261218_photo_record_guard_test.sql（mp_push_guard_test，只认测试家庭，不动正式 mp_push）。
--
-- 两个口子：
--   1. 旧页面认不得只有 path 的照片记录，会写 photo:<菜> = {pending:true} 同步上来，盖掉有效的 {path}；
--   2. 旧页面离线时排队的「过期 src」，重连后会把新 path 盖回旧公开地址。
-- 规则：photo:* 这一条，库里现有的没删、带 path；新写进来的没删、没有 path ——
--   只有写入「依据的版本」(base) 不早于库里这一条的 updated_at，才算是看着当前图做的主动换图（比如手动换照片），照常写；
--   没带 base（旧页面）、或者 base 比库里旧（离线排队的过期写入），一律不覆盖，保留原记录，
--   并刷新 updated_at，让发这条的手机下次拉取拿回库里的有效记录。
--   带 path 的写入（新版换图）、删除，照常写。
-- base 是新版前端推送时带的：它上次从服务器拉到这一条时的 updated_at（js/store.js 的 sat）。

-- true = 这次写入不该覆盖，保留库里的
create or replace function public.mp_photo_keep(item_id text, old_data jsonb, old_deleted boolean, old_at timestamptz,
                                                new_data jsonb, new_deleted boolean, new_base timestamptz)
returns boolean language sql immutable as $$
  select item_id like 'photo:%'
     and not old_deleted and old_data ? 'path'
     and not new_deleted and not (new_data ? 'path')
     and (new_base is null or new_base < old_at);
$$;

-- base 是客户端传的字符串，转不了就当没带（null）
create or replace function public.mp_ts_or_null(s text)
returns timestamptz language plpgsql immutable as $$
begin
  return s::timestamptz;
exception when others then
  return null;
end; $$;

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
           left(x->>'by', 40) as by, public.mp_ts_or_null(x->>'base') as base
    from jsonb_array_elements(items) x where x->>'id' is not null
  ), kept as (
    update public.mp_items m set updated_at = clock_timestamp()
    from incoming i
    where m.household = h and m.id = i.id
      and public.mp_photo_keep(m.id, m.data, m.deleted, m.updated_at, i.data, i.del, i.base)
    returning m.id
  )
  insert into public.mp_items (household, id, data, deleted, updated_by, updated_at)
  select h, i.id, i.data, i.del, i.by, clock_timestamp()
  from incoming i where i.id not in (select id from kept)
  on conflict (household, id) do update
    set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp();
  return json_build_object('ok', true, 'now', clock_timestamp());
end; $$;

revoke all on function public.mp_push(text, jsonb) from public;
grant execute on function public.mp_push(text, jsonb) to anon, authenticated;
revoke all on function public.mp_photo_keep(text, jsonb, boolean, timestamptz, jsonb, boolean, timestamptz) from public;
revoke all on function public.mp_ts_or_null(text) from public;
