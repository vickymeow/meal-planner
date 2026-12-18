-- 照片记录保护的「测试副本」（小管家 #141984）：不动正式 mp_push，只给测试家庭和预览用。
-- 执行这份：新建 mp_push_guard_test 和它用的两个小函数；正式 mp_push 不变，家里照旧。
-- 只认测试家庭：mp_secrets 里 k = 'shoptest-household' 那一行的 v（跟 mp-mcp-shoptest 同一个测试家庭）；别的家庭一律拒。
-- 预览打开时加 ?pushrpc=guardtest，这部手机就改用这个函数推送（js/store.js），?pushrpc=off 换回来。
-- 规则跟 20261218_photo_record_guard.sql 一模一样，测过了再决定要不要换正式的。

create or replace function public.mp_photo_keep(item_id text, old_data jsonb, old_deleted boolean, old_at timestamptz,
                                                new_data jsonb, new_deleted boolean, new_base timestamptz)
returns boolean language sql immutable as $$
  select item_id like 'photo:%'
     and not old_deleted and old_data ? 'path'
     and not new_deleted and not (new_data ? 'path')
     and (new_base is null or new_base < old_at);
$$;

create or replace function public.mp_ts_or_null(s text)
returns timestamptz language plpgsql immutable as $$
begin
  return s::timestamptz;
exception when others then
  return null;
end; $$;

create or replace function public.mp_push_guard_test(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
begin
  if h is null or h <> coalesce((select v from public.mp_secrets where k = 'shoptest-household'), '') then
    raise exception 'test household only' using errcode = '28000';
  end if;
  if not exists (select 1 from public.mp_households where id = h) then
    raise exception 'unknown household' using errcode = '28000';
  end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 300 or pg_column_size(items) > 2000000 then
    raise exception 'bad payload';
  end if;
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

revoke all on function public.mp_push_guard_test(text, jsonb) from public;
grant execute on function public.mp_push_guard_test(text, jsonb) to anon, authenticated;
revoke all on function public.mp_photo_keep(text, jsonb, boolean, timestamptz, jsonb, boolean, timestamptz) from public;
revoke all on function public.mp_ts_or_null(text) from public;

-- 测完不要了：drop function public.mp_push_guard_test(text, jsonb);
