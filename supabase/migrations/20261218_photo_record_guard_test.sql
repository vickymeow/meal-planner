-- 照片记录保护的「测试副本」（小管家 #141984、#142017、#142103、#142110）：不动正式 mp_push / mp_push_server，只给测试家庭和预览用。
-- 执行这份：新建
--   mp_push_guard_test（客户端推送，anon 可调）、mp_push_server_test、mp_photo_marker_test（服务端用，只给 service_role），
--   和它们专用的小函数 mp_photo_keep_test、mp_with_ver_test、mp_photo_marker_of_test、mp_test_household_check。
--   函数名都带 _test，跟正式版分开，重跑这份不会改到正式函数的判断。
-- 只认测试家庭：先取 mp_secrets 里 k = 'shoptest-household' 那一行的 v；v 没有或者是空串，一律拒；h 跟 v 不一样也拒。
-- 预览打开时加 ?pushrpc=guardtest，这部手机就改用 mp_push_guard_test 推送（js/store.js），?pushrpc=off 换回来。
-- 画图结果迟到：部署 mp-ai 的测试副本（mp-ai-hotfix，把 index.ts 里 TEST_MODE 改成 true），
--   它就改用 mp_push_server_test / mp_photo_marker_test；这两个不存在时直接报错，不退回 mp_push / mp_push_server。
-- 规则跟 20261218_photo_record_guard.sql 一模一样：
--   库里有 _ver 时，带不带 path 都要 base 相等；没 _ver 的老记录只挡 path 为空的写入；
--   删除也打 _ver；标记三种 'none' / 'del:'||_ver（老删除 'del:legacy'）/ 有图的 _ver；一批里 id 重复整批拒。

create or replace function public.mp_test_household_check(h text)
returns void language plpgsql stable security definer set search_path = public as $$
declare v text;
begin
  select s.v into v from public.mp_secrets s where s.k = 'shoptest-household';
  if v is null or v = '' or h is distinct from v then
    raise exception 'test household only' using errcode = '28000';
  end if;
  if not exists (select 1 from public.mp_households where id = h) then
    raise exception 'unknown household' using errcode = '28000';
  end if;
end; $$;

create or replace function public.mp_photo_keep_test(item_id text, old_data jsonb, old_deleted boolean,
                                                     new_data jsonb, new_deleted boolean, new_base text)
returns boolean language sql immutable as $$
  select item_id like 'photo:%'
     and not old_deleted and coalesce(old_data->>'path', '') <> ''
     and not new_deleted
     and (
       (coalesce(new_data->>'path', '') = '' and coalesce(new_data->>'src', '') = '')
       or case
            when coalesce(old_data->>'_ver', '') <> '' then new_base is null or new_base is distinct from (old_data->>'_ver')
            else coalesce(new_data->>'path', '') = ''
          end
     );
$$;

-- 删除也打 _ver
create or replace function public.mp_with_ver_test(item_id text, data jsonb)
returns jsonb language sql volatile as $$
  select case when item_id like 'photo:%' then coalesce(data, '{}'::jsonb) || jsonb_build_object('_ver', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) else data end;
$$;

create or replace function public.mp_photo_marker_of_test(found boolean, data jsonb, deleted boolean)
returns text language sql immutable as $$
  select case
    when not coalesce(found, false) then 'none'
    when deleted then 'del:' || coalesce(nullif(data->>'_ver', ''), 'legacy')
    when coalesce(data->>'path', '') = '' and coalesce(data->>'src', '') = '' then 'none'
    else coalesce(nullif(data->>'_ver', ''), 'c:' || md5(coalesce(data->>'path', '') || '|' || coalesce(data->>'src', '')))
  end;
$$;

create or replace function public.mp_payload_check_test(items jsonb)
returns void language plpgsql immutable as $$
begin
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 300 or pg_column_size(items) > 2000000 then
    raise exception 'bad payload';
  end if;
  if exists (select 1 from jsonb_array_elements(items) x where x->>'id' is not null
             group by x->>'id' having count(*) > 1) then
    raise exception 'duplicate id in batch';
  end if;
end; $$;

create or replace function public.mp_push_guard_test(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
begin
  perform public.mp_test_household_check(h);
  perform public.mp_payload_check_test(items);
  with incoming as (
    select x->>'id' as id, coalesce(x->'data', '{}'::jsonb) as data, coalesce((x->>'deleted')::boolean, false) as del,
           left(x->>'by', 40) as by, x->>'base' as base
    from jsonb_array_elements(items) x where x->>'id' is not null
  ), kept as (
    update public.mp_items m set updated_at = clock_timestamp()
    from incoming i
    where m.household = h and m.id = i.id
      and public.mp_photo_keep_test(m.id, m.data, m.deleted, i.data, i.del, i.base)
    returning m.id
  )
  insert into public.mp_items (household, id, data, deleted, updated_by, updated_at)
  select h, i.id, public.mp_with_ver_test(i.id, i.data), i.del, i.by, clock_timestamp()
  from incoming i where i.id not in (select id from kept)
  on conflict (household, id) do update
    set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp();
  return json_build_object('ok', true, 'now', clock_timestamp());
end; $$;

create or replace function public.mp_photo_marker_test(h text, item_id text)
returns text language plpgsql stable security definer set search_path = public as $$
begin
  perform public.mp_test_household_check(h);
  return coalesce((select public.mp_photo_marker_of_test(true, m.data, m.deleted) from public.mp_items m
                   where m.household = h and m.id = item_id), 'none');
end; $$;

create or replace function public.mp_push_server_test(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
declare written text[];
begin
  perform public.mp_test_household_check(h);
  perform public.mp_payload_check_test(items);
  with incoming as (
    select x->>'id' as id, coalesce(x->'data', '{}'::jsonb) as data, coalesce((x->>'deleted')::boolean, false) as del,
           left(x->>'by', 40) as by, x->>'expect' as expect
    from jsonb_array_elements(items) x where x->>'id' is not null
  ), ins as (
    insert into public.mp_items as m (household, id, data, deleted, updated_by, updated_at)
    select h, i.id, public.mp_with_ver_test(i.id, i.data), i.del, i.by, clock_timestamp()
    from incoming i
    where i.expect is null or i.expect = 'none'
       or exists (select 1 from public.mp_items e where e.household = h and e.id = i.id)
    on conflict (household, id) do update
      set data = excluded.data, deleted = excluded.deleted, updated_by = excluded.updated_by, updated_at = clock_timestamp()
      where (select i2.expect from incoming i2 where i2.id = m.id) is null
         or (select i2.expect from incoming i2 where i2.id = m.id) = public.mp_photo_marker_of_test(true, m.data, m.deleted)
    returning m.id
  )
  select coalesce(array_agg(id), '{}') into written from ins;
  return json_build_object('ok', true, 'now', clock_timestamp(),
    'skipped', coalesce((select json_agg(x->>'id') from jsonb_array_elements(items) x
                         where x->>'id' is not null and not ((x->>'id') = any(written))), '[]'::json));
end; $$;

revoke all on function public.mp_push_guard_test(text, jsonb) from public;
grant execute on function public.mp_push_guard_test(text, jsonb) to anon, authenticated;
revoke all on function public.mp_push_server_test(text, jsonb) from public, anon, authenticated;
grant execute on function public.mp_push_server_test(text, jsonb) to service_role;
revoke all on function public.mp_photo_marker_test(text, text) from public, anon, authenticated;
grant execute on function public.mp_photo_marker_test(text, text) to service_role;
revoke all on function public.mp_test_household_check(text) from public, anon, authenticated;
revoke all on function public.mp_payload_check_test(jsonb) from public;
revoke all on function public.mp_photo_keep_test(text, jsonb, boolean, jsonb, boolean, text) from public;
revoke all on function public.mp_with_ver_test(text, jsonb) from public;
revoke all on function public.mp_photo_marker_of_test(boolean, jsonb, boolean) from public;

-- 测完不要了，一起删（删之前问 Vicky）：
-- drop function public.mp_push_guard_test(text, jsonb);
-- drop function public.mp_push_server_test(text, jsonb);
-- drop function public.mp_photo_marker_test(text, text);
-- drop function public.mp_test_household_check(text);
-- drop function public.mp_payload_check_test(jsonb);
-- drop function public.mp_photo_keep_test(text, jsonb, boolean, jsonb, boolean, text);
-- drop function public.mp_with_ver_test(text, jsonb);
-- drop function public.mp_photo_marker_of_test(boolean, jsonb, boolean);
