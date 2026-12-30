-- =====================================================================
-- 011_task_perf.sql  (2026-12-30，任务系统性能优化迁移)
--
-- 用途：新增两个 SECURITY DEFINER RPC，把登录/任务加载的多次跨洋串行请求
--      合并为单次数据库往返（不修改任何表结构、不删除/变更任何业务数据）
--   1) public.get_user_tasks_bootstrap(p_user_id uuid) returns jsonb
--      事务内先调用已上线的 public.init_user_tasks(p_user_id) 完成补缺行 +
--      按 Asia/Shanghai 重置到期 daily/weekly，再一次性聚合
--      public.user_tasks_view 全部行，返回
--      {ok, tasks, created, reset, total}；tasks 每行字段与视图列完全一致
--      （排序 task_type_name ASC, action_type DESC，与前端 getUserTasks 一致）。
--   2) public.complete_user_login(p_user_id uuid) returns jsonb
--      单事务内按 Asia/Shanghai 计算连续登录天数、原子更新 profiles
--      (last_login / consecutive_logins / updated_at)、当天首次登录时推进
--      'login' 与 'consecutive_login' 任务，并回读最新 profile，返回
--      {ok, profile, first_today, consecutive_logins, tasks}（tasks 为最新完整任务列表，
--      供前端写入本地缓存，使首次打开任务页无需额外跨洋 RTT）。
--   两个函数均强制 auth.uid() = p_user_id，仅授 EXECUTE 给 authenticated，
--      收回 anon / public 执行权限；均 set search_path = public, pg_temp。
--
-- 幂等性：均为 create or replace function + 显式 revoke/grant，可重复执行；
--      重复调用 RPC 本身亦安全：bootstrap 的 init_user_tasks 幂等，
--      complete_user_login 以 row-level lock + 北京日期比较保证同日不重复加分。
--
-- 性能收益（线上实测 RTT 250–550ms/请求，浏览器上海直连新加坡）：
--   * 登录页 completeLogin 原为 5 层串行 RTT（GET profiles -> PATCH profiles
--     -> 2×advance_task_progress -> refreshProfile 强制 GET profiles）；
--     改为一次调用 complete_user_login 即可完成计算/写资料/推任务/回读 profile，
--     约 1.25–2.75s 的串行等待收敛为 1 次 RTT（如前端仍需全量 profile，
--     可直接消费返回体 profile，避免额外 refreshProfile）。
--   * 任务页初始化原为 init_user_tasks + user_tasks_view 至少 2 次 RTT，
--     合并为 1 次 get_user_tasks_bootstrap。
--
-- 前置备份建议：本次纯新增函数，不删数据、不改表结构、不动既有 RLS/触发器，
--      风险低；仍建议执行前按 010 的方式做一次手动逻辑备份或分支库预演：
--        pg_dump "$SUPABASE_DB_URL" --data-only --inserts \
--          -t public.profiles -t public.user_tasks \
--          -f blog-db-backup-before-011.sql
--      建议单事务执行：psql -1 -f sql/011_task_perf.sql
--      （或 Supabase SQL Editor 一次整体执行）。
--
-- 回滚方式：psql -1 -f sql/011_revert.sql
--      仅 drop 这两个函数（其 GRANT 随函数一并移除），不触碰任何数据。
--
-- 执行末尾 notify pgrst, 'reload schema'; 以刷新 PostgREST schema 缓存。
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. public.get_user_tasks_bootstrap(p_user_id uuid) returns jsonb
--    依赖 010 已上线的 init_user_tasks / user_tasks_view。
--    SECURITY DEFINER 以 owner 身份运行；视图 security_invoker=on 时调用者
--    即函数 owner（绕过底层表 RLS），且 p_user_id 已与 auth.uid() 绑定，
--    因此不会越权读取他人任务行。
-- ---------------------------------------------------------------------
create or replace function public.get_user_tasks_bootstrap(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_init jsonb;
  v_tasks jsonb;
begin
  if v_uid is null or v_uid <> p_user_id then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;

  -- 与 init_user_tasks 等价的补缺行 + 北京时间重置；其末尾会把
  -- app.bypass_task_reset / app.bypass_counter_guard 复位为 'off'，
  -- 不影响后续只读聚合。
  v_init := public.init_user_tasks(p_user_id);

  select coalesce(
           jsonb_agg(to_jsonb(v) order by v.task_type_name asc, v.action_type desc),
           '[]'::jsonb
         )
  into v_tasks
  from public.user_tasks_view v
  where v.user_id = p_user_id;

  return jsonb_build_object(
    'ok', true,
    'tasks', v_tasks,
    'created', coalesce((v_init ->> 'created')::integer, 0),
    'reset', coalesce((v_init ->> 'reset')::integer, 0),
    'total', jsonb_array_length(v_tasks)
  );
end;
$$;

comment on function public.get_user_tasks_bootstrap(uuid) is
  '单次往返完成 init_user_tasks + user_tasks_view 任务列表聚合，返回 {ok, tasks, created, reset, total}';

revoke execute on function public.get_user_tasks_bootstrap(uuid) from public, anon;
grant execute on function public.get_user_tasks_bootstrap(uuid) to authenticated;


-- ---------------------------------------------------------------------
-- 2. public.complete_user_login(p_user_id uuid) returns jsonb
--    变量一律以 v_ 前缀命名，避免与 profiles 列名冲突。
--    profiles.last_login 在 init.sql:9 为 TIMESTAMP（无时区），而前端
--    (src/utils/task.ts:145、auth-context.tsx:95/209) 写入的是
--    new Date().toISOString()（UTC ISO 字符串），落入无时区列时保存的是
--    UTC 挂钟值；直接对 timestamp 做 `last_login at time zone 'Asia/Shanghai'`
--    会先按上海解释挂钟值再按会话时区转 date，导致凌晨/跨日误判。
--    因此按 pg_typeof 分支：
--      * timestamp without time zone -> 先按 UTC 还原 instant，再取上海日期；
--      * timestamptz                 -> 直接取上海日期。
--    若将来把 last_login 改为 timestamptz，本函数仍保持正确。
-- ---------------------------------------------------------------------
create or replace function public.complete_user_login(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_today date := (now() at time zone 'Asia/Shanghai')::date;
  v_last_date date;
  v_old_days integer := 0;
  v_username text;
  v_days integer;
  v_first_today boolean;
  v_profile public.profiles%rowtype;
  v_tasks jsonb;
begin
  if v_uid is null or v_uid <> p_user_id then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;

  -- FOR UPDATE 串行化同一用户的并发登录，避免两个事务同时判定为当天首次登录
  -- 表别名用 prof 且回读用 select *，避免 PL/pgSQL 的 INTO/别名名称解析歧义
  select
    case
      when pg_typeof(prof.last_login) = 'timestamp without time zone'::regtype
        then ((prof.last_login at time zone 'UTC') at time zone 'Asia/Shanghai')::date
      else (prof.last_login at time zone 'Asia/Shanghai')::date
    end,
    coalesce(prof.consecutive_logins, 0),
    prof.username
  into v_last_date, v_old_days, v_username
  from public.profiles prof
  where prof.user_id = p_user_id
  order by prof.username asc
  limit 1
  for update of prof;

  if not found or v_last_date is null then
    v_days := 1;
    v_first_today := true;
  else
    v_first_today := (v_last_date <> v_today);
    v_days := case
      when v_today - v_last_date = 1 then v_old_days + 1
      when v_today - v_last_date = 0 then v_old_days
      else 1
    end;
  end if;

  -- SECURITY DEFINER 以 owner 身份执行，绕过 profiles RLS；
  -- last_login = now() 对无时区列按会话时区(UTC)写入，与既有客户端写入格式一致
  update public.profiles prof
  set last_login = now(),
      consecutive_logins = v_days,
      updated_at = now()
  where prof.user_id = p_user_id
    and prof.username = v_username;

  if v_first_today then
    -- advance_task_progress 内部会复位 app.bypass_task_reset，
    -- 第二次调用会自行重新开启，互不影响
    perform public.advance_task_progress(v_uid, 'login', 1, false);
    perform public.advance_task_progress(v_uid, 'consecutive_login', v_days, true);
  end if;

  select * into v_profile
  from public.profiles
  where user_id = p_user_id
    and username = v_username
  limit 1;

  -- 登录时顺带幂等补齐/重置任务并聚合完整列表（DB 内 <5ms，不增加跨洋 RTT），
  -- 前端写入 localStorage 任务缓存后，首次打开任务页即可瞬时渲染
  perform public.init_user_tasks(p_user_id);

  select coalesce(
           jsonb_agg(to_jsonb(v) order by v.task_type_name asc, v.action_type desc),
           '[]'::jsonb
         )
  into v_tasks
  from public.user_tasks_view v
  where v.user_id = p_user_id;

  return jsonb_build_object(
    'ok', true,
    'profile', case when found then to_jsonb(v_profile) else null::jsonb end,
    'first_today', v_first_today,
    'consecutive_logins', v_days,
    'tasks', v_tasks
  );
end;
$$;

comment on function public.complete_user_login(uuid) is
  '单次往返完成北京时间连续登录计算、profiles 原子更新、当日首次登录任务推进与最新 profile 回读';

revoke execute on function public.complete_user_login(uuid) from public, anon;
grant execute on function public.complete_user_login(uuid) to authenticated;


-- 通知 PostgREST 重载 schema 缓存
notify pgrst, 'reload schema';
