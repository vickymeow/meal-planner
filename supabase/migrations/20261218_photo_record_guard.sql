-- 照片记录保护（小管家 #141964，照 Codex #141961）——只在分支上，没在正式库执行；执行前要 Vicky 点头（改同步函数）。
--
-- 问题：线上旧页面认不得只有 path 的照片记录，会当成「没图」去重画，先在本地写 photo:<菜> = {pending:true} 并同步上来，
--       把库里有效的 {path} 记录盖掉（生成虽然被 mp-ai 拦了，记录已经被冲）。
-- 规则（在 mp_push 里原子判断）：
--   photo:* 这一条，库里现有的没删、带 path；新写进来的没删、既没有 path 也没有 src（就是 pending / failed 这类状态）
--   → 不覆盖，保留原来的数据；但把 updated_at 刷新一下，这样发这条的手机下次拉取会拿回库里的有效记录。
--   新版换图（带 path）、手动换照片（带 src）、主动删掉（deleted），照样能写。
-- 新版前端把「正在画 / 画失败」写到单独的 photojob:<菜>，不再写进 photo:<菜>。

create or replace function public.mp_push(h text, items jsonb)
returns json language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mp_households where id = h) then
    raise exception 'unknown household' using errcode = '28000';
  end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 300 or pg_column_size(items) > 2000000 then
    raise exception 'bad payload';
  end if;
  insert into public.mp_items (household, id, data, deleted, updated_by, updated_at)
  select h, x->>'id', coalesce(x->'data', '{}'::jsonb), coalesce((x->>'deleted')::boolean, false), left(x->>'by', 40), clock_timestamp()
  from jsonb_array_elements(items) x where x->>'id' is not null
  on conflict (household, id) do update
    set data = case when public.mp_photo_keep(mp_items.id, mp_items.data, mp_items.deleted, excluded.data, excluded.deleted) then mp_items.data else excluded.data end,
        deleted = case when public.mp_photo_keep(mp_items.id, mp_items.data, mp_items.deleted, excluded.data, excluded.deleted) then mp_items.deleted else excluded.deleted end,
        updated_by = case when public.mp_photo_keep(mp_items.id, mp_items.data, mp_items.deleted, excluded.data, excluded.deleted) then mp_items.updated_by else excluded.updated_by end,
        updated_at = clock_timestamp();
  return json_build_object('ok', true, 'now', clock_timestamp());
end; $$;

-- true = 这次写入不该覆盖，保留库里的
create or replace function public.mp_photo_keep(id text, old_data jsonb, old_deleted boolean, new_data jsonb, new_deleted boolean)
returns boolean language sql immutable as $$
  select id like 'photo:%'
     and not old_deleted and old_data ? 'path'
     and not new_deleted and not (new_data ? 'path') and not (new_data ? 'src');
$$;

revoke all on function public.mp_push(text, jsonb) from public;
grant execute on function public.mp_push(text, jsonb) to anon, authenticated;
revoke all on function public.mp_photo_keep(text, jsonb, boolean, jsonb, boolean) from public;
