-- =====================================================================
-- 010_task_system_fix.sql  (2026-12-30，线上只读核查与 007/008/009 同库)
--
-- 用途：修复博客任务系统的四个线上缺陷
--   1) user_tasks 因缺少 (user_id, task_id) 唯一约束产生 275 行重复数据
--      （25 任务 × 11 份，全部属于站长 7ce2ac44-38b0-4db2-a5e7-d258ded99611）：
--      按优先级保留最优行后加 UNIQUE 约束。task_reward_history 仅按 task_id 关联，
--      不引用 usertask_id，删除重复行不会破坏历史外键。
--   2) advance_task_progress 身份校验漏洞（匿名可推进任意用户进度）+ 跨日重置
--      把当天首次累加清零：改为强制 auth.uid() = p_user_id、仅 authenticated
--      可执行，并在 RPC 内按 reset_frequency + Asia/Shanghai 周期把「重置 + 累加」
--      合并到同一次 UPDATE；check_task_reset 同步改为基于 NEW.updated_at 判定，
--      不再二次清零。
--   3) 新增服务端幂等初始化/重置 RPC public.init_user_tasks(uuid) returns jsonb，
--      补齐活跃任务缺行 + 按北京时间重置到期 daily/weekly 任务，返回
--      {ok, created, reset, total}。
--   4) 删除遗留坏函数 public.update_user_rewards（引用不存在的 profiles.id；
--      007_rls_enable_and_lockdown.sql 已确认前端未使用并收回其 EXECUTE，
--      src/utils/task.ts:119 亦注释其已失效），故直接 drop，不做修复。
--   5) 授权收口：advance_task_progress / init_user_tasks 仅 authenticated 可执行，
--      revoke anon 与 public。
--
-- 幂等性：全部语句可重复执行（去重窗口 rn>1 重复执行删 0 行；唯一约束存在时
--      跳过 ALTER；函数均为 create or replace；坏函数 drop if exists）。
--      但注意：重复执行不会「恢复」已删除的重复行。
--
-- 前置备份建议（强烈建议，执行前完成）：
--   a) Supabase Dashboard -> Database -> Backups 做一次手动逻辑备份；或
--   b) 仅备份任务相关数据（示例，替换连接串）：
--        pg_dump "$SUPABASE_DB_URL" \
--          --data-only --inserts \
--          -t public.user_tasks -t public.tasks \
--          -t public.task_reward_history \
--          -f blog-db-backup-before-010.sql
--   c) 预演：在独立分支库或单事务中执行后先核对 25 行 / 唯一约束 / RPC 行为，
--      确认无误再 COMMIT；不要直接对生产库盲目执行。
--      执行方式：psql -1 -f sql/010_task_system_fix.sql（保证单事务）
--                或 Supabase SQL Editor 一次整体执行。
--
-- 回滚方式：psql -1 -f sql/010_revert.sql
--      重要：回滚只能删除新增 RPC、恢复旧函数与 anon 授权、删除唯一约束；
--      被删除的 250 条重复行无法自动恢复，必须从上述前置备份导入。
--      回滚会重新打开「匿名推进任意用户进度」漏洞，仅限应急。
--
-- 配套建议（不在本次 SQL 范围内）：前端在登录/任务页加载时调用
--      supabase.rpc('init_user_tasks', { p_user_id: userId })，替代客户端
--      initUserTasks 的逐条重置；advance_task_progress 自身已具备补缺行与
--      周期内重置能力，因此即使未先调用 init_user_tasks 也不会丢当日进度。
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. 去重（CTID + 窗口函数，单事务内先删后加约束）
--    优先级：is_claimed=true > current_count 最大 > updated_at 最新 > usertask_id 最小
--    以 owner 身份执行（RLS 对表 owner 不生效，确保能看到全表重复行）。
-- ---------------------------------------------------------------------
with ranked as (
  select
    ut.ctid,
    row_number() over (
      partition by ut.user_id, ut.task_id
      order by
        coalesce(ut.is_claimed, false) desc,
        coalesce(ut.current_count, 0) desc nulls last,
        ut.updated_at desc nulls last,
        ut.usertask_id asc
    ) as rn
  from public.user_tasks ut
)
delete from public.user_tasks ut
using ranked r
where ut.ctid = r.ctid
  and r.rn > 1;

-- 唯一约束：幂等添加（若已存在则跳过）
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.user_tasks'::regclass
      and conname = 'uq_user_tasks_user_task'
  ) then
    alter table public.user_tasks
      add constraint uq_user_tasks_user_task unique (user_id, task_id);
  end if;
end $$;


-- ---------------------------------------------------------------------
-- 2. 北京时间（Asia/Shanghai）周期辅助函数
--    daily  -> 北京时间自然日（UTC+8 跨日与前端一致）
--    weekly -> 北京时间 ISO 周一（周一为一周起点）
--    none/其他 -> NULL，永不重置
--    全部 SECURITY INVOKER 内部工具函数，收回 PUBLIC/anon/authenticated 的
--    EXECUTE，仅由下方 SECURITY DEFINER RPC 与触发器内部调用。
-- ---------------------------------------------------------------------
create or replace function public.task_period_start(
  p_reset_frequency text,
  p_at timestamptz
)
returns date
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_reset_frequency = 'daily' then
      (p_at at time zone 'Asia/Shanghai')::date
    when p_reset_frequency = 'weekly' then
      date_trunc('week', (p_at at time zone 'Asia/Shanghai')::timestamp)::date
    else null
  end;
$$;

create or replace function public.is_user_task_due_for_reset(
  p_reset_frequency text,
  p_last_updated_at timestamptz,
  p_now timestamptz default now()
)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select p_reset_frequency in ('daily', 'weekly')
     and p_last_updated_at is not null
     and public.task_period_start(p_reset_frequency, p_last_updated_at)
         < public.task_period_start(p_reset_frequency, p_now);
$$;

revoke execute on function public.task_period_start(text, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.is_user_task_due_for_reset(text, timestamptz, timestamptz)
  from public, anon, authenticated;


-- ---------------------------------------------------------------------
-- 3. 修复 check_task_reset 触发器函数
--    旧实现的问题：
--      * 用 UTC CURRENT_DATE / DATE(OLD.updated_at) 判定，跨日有 8 小时偏差；
--      * 在 BEFORE UPDATE 中直接把 NEW.current_count := 0，导致 RPC 的
--        SET current_count = old + p_increment 在跨日首次累加时被清零，
--        当天进度丢失。
--    新实现：
--      * 周期判定统一走 Asia/Shanghai 的 task_period_start；
--      * 以 NEW.updated_at 判断本次 UPDATE 是否已把时间戳推进到当前周期：
--        advance_task_progress / init_user_tasks / 客户端回退路径均写入 now()，
--        因此不再二次清零，重置与累加合并在 RPC 的同一次 SET 中完成；
--        仅当调用方未刷新 updated_at（仍停在上个周期）时按旧语义复位并补 now()；
--      * 服务端 RPC 可通过 app.bypass_task_reset='on' 显式豁免；
--      * 额外拦截「用上一周期已完成未领取的进度直接领奖」：claim_task_reward
--        设置了 app.bypass_counter_guard='on' 会绕过 guard_user_tasks_claim，
--        此处补周期校验，要求先调用 init_user_tasks 重置后再完成/领取。
--    触发器注册名不变（线上为 trigger_check_task_reset，建表脚本 init.sql:314），
--    故只 replace 函数，不 drop/create trigger。
-- ---------------------------------------------------------------------
create or replace function public.check_task_reset()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_freq text;
  v_now timestamptz := now();
begin
  if tg_op <> 'UPDATE' then
    return new;
  end if;

  if current_setting('app.bypass_task_reset', true) = 'on' then
    return new;
  end if;

  select t.reset_frequency into v_freq
  from public.tasks t
  where t.task_id = new.task_id;

  if v_freq is null or v_freq not in ('daily', 'weekly') then
    return new;
  end if;

  if new.is_claimed is true
     and old.is_claimed is not true
     and public.is_user_task_due_for_reset(
           v_freq, coalesce(old.updated_at, old.created_at), v_now
         )
  then
    raise exception 'TASK_PERIOD_EXPIRED: call init_user_tasks before claiming'
      using errcode = 'P0001';
  end if;

  if not public.is_user_task_due_for_reset(
           v_freq, coalesce(new.updated_at, new.created_at), v_now
         )
  then
    return new;
  end if;

  new.current_count := 0;
  new.is_completed := false;
  new.is_claimed := false;
  new.completed_at := null;
  new.claimed_at := null;
  new.updated_at := v_now;
  return new;
end;
$$;

comment on function public.check_task_reset() is
  'BEFORE UPDATE 周期复位：Asia/Shanghai daily/weekly，已在当前周期推进 updated_at 的行不再二次清零';

revoke execute on function public.check_task_reset() from public, anon, authenticated;


-- ---------------------------------------------------------------------
-- 4. 修复 advance_task_progress
--    * 身份校验：auth.uid() 必须非空且等于 p_user_id（修复匿名越权）；
--    * 撤销 anon EXECUTE，仅授 authenticated；
--    * 自愈补齐当前 action_type 下缺失的活跃任务行（on conflict do nothing），
--      避免去重后/新用户首次动作丢进度；
--    * 在 matched CTE 中用FOR UPDATE OF ut 锁本人未领取行，按 reset_frequency
--      与北京时间判断是否需要重置：需要重置时新值 = least(p_increment, required_count)，
--      否则 = least(old + p_increment, required_count)，与「触发器中清零」解耦；
--    * 同步维护 is_completed，updated_at 统一置为同一个 v_now；
--    * 设置 app.bypass_task_reset='on' 防止触发器重复清零。
--    SECURITY DEFINER 以 owner 身份执行，绕过 tasks/user_tasks 的 RLS。
-- ---------------------------------------------------------------------
create or replace function public.advance_task_progress(
  p_user_id uuid,
  p_action_type text,
  p_increment integer default 1,
  p_absolute boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_delta integer := greatest(coalesce(p_increment, 0), 0);
  v_updated_count integer := 0;
begin
  if v_uid is null or v_uid <> p_user_id then
    raise exception 'AUTH_REQUIRED: can only advance own tasks' using errcode = '42501';
  end if;

  perform set_config('app.bypass_counter_guard', 'on', true);
  perform set_config('app.bypass_task_reset', 'on', true);

  insert into public.user_tasks
    (user_id, task_id, current_count, is_completed, is_claimed, created_at, updated_at)
  select p_user_id, t.task_id, 0, false, false, v_now, v_now
  from public.tasks t
  where coalesce(t.is_active, true) is true
    and t.action_type = p_action_type
  on conflict (user_id, task_id) do nothing;

  with matched as (
    select
      ut.usertask_id,
      ut.current_count as old_count,
      coalesce(ut.updated_at, ut.created_at) as old_updated_at,
      t.required_count,
      t.reset_frequency
    from public.user_tasks ut
    join public.tasks t on t.task_id = ut.task_id
    where ut.user_id = p_user_id
      and t.action_type = p_action_type
      and coalesce(t.is_active, true) is true
      and coalesce(ut.is_claimed, false) is false
    for update of ut
  ),
  computed as (
    select
      m.usertask_id,
      m.required_count,
      case
        when coalesce(p_absolute, false) then least(v_delta, m.required_count)
        when public.is_user_task_due_for_reset(m.reset_frequency, m.old_updated_at, v_now)
          then least(v_delta, m.required_count)
        else least(coalesce(m.old_count, 0) + v_delta, m.required_count)
      end as new_count
    from matched m
  )
  update public.user_tasks ut
  set current_count = c.new_count,
      is_completed = (c.new_count >= c.required_count),
      updated_at = v_now
  from computed c
  where ut.usertask_id = c.usertask_id;

  get diagnostics v_updated_count = row_count;

  -- 事务局部豁免必须在返回前复位，避免同一事务后续 UPDATE 绕过 guard / 周期复位
  perform set_config('app.bypass_task_reset', 'off', true);
  perform set_config('app.bypass_counter_guard', 'off', true);

  return jsonb_build_object('ok', true, 'updated', v_updated_count);
end;
$$;

comment on function public.advance_task_progress(uuid, text, integer, boolean) is
  '原子推进本人任务进度：强制 auth.uid()=p_user_id，Asia/Shanghai 周期内重置与累加合并';

revoke execute on function public.advance_task_progress(uuid, text, integer, boolean)
  from public, anon;
grant execute on function public.advance_task_progress(uuid, text, integer, boolean)
  to authenticated;


-- ---------------------------------------------------------------------
-- 5. 新增 public.init_user_tasks(p_user_id uuid) returns jsonb
--    单事务内完成：补缺行 + 重置到期 daily/weekly 任务，返回汇总。
--    「当日/当周已完成但未领取」的行 updated_at 落在当前周期，不会被重置；
--    刚经 advance_task_progress 累加的行同理不会被清零。
--    SECURITY DEFINER 以 owner 身份执行，绕过 tasks/user_tasks 的 RLS。
-- ---------------------------------------------------------------------
create or replace function public.init_user_tasks(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_created integer := 0;
  v_reset integer := 0;
  v_total integer := 0;
begin
  if v_uid is null or v_uid <> p_user_id then
    raise exception 'AUTH_REQUIRED: can only init own tasks' using errcode = '42501';
  end if;

  perform set_config('app.bypass_counter_guard', 'on', true);
  perform set_config('app.bypass_task_reset', 'on', true);

  insert into public.user_tasks
    (user_id, task_id, current_count, is_completed, is_claimed, created_at, updated_at)
  select v_uid, t.task_id, 0, false, false, v_now, v_now
  from public.tasks t
  where coalesce(t.is_active, true) is true
  on conflict (user_id, task_id) do nothing;
  get diagnostics v_created = row_count;

  with due as (
    select ut.usertask_id
    from public.user_tasks ut
    join public.tasks t on t.task_id = ut.task_id
    where ut.user_id = v_uid
      and coalesce(t.is_active, true) is true
      and public.is_user_task_due_for_reset(
            t.reset_frequency,
            coalesce(ut.updated_at, ut.created_at),
            v_now
          )
    for update of ut
  )
  update public.user_tasks ut
  set current_count = 0,
      is_completed = false,
      is_claimed = false,
      completed_at = null,
      claimed_at = null,
      updated_at = v_now
  from due d
  where ut.usertask_id = d.usertask_id;
  get diagnostics v_reset = row_count;

  select count(*)::integer into v_total
  from public.user_tasks
  where user_id = v_uid;

  perform set_config('app.bypass_task_reset', 'off', true);
  perform set_config('app.bypass_counter_guard', 'off', true);

  return jsonb_build_object(
    'ok', true,
    'created', v_created,
    'reset', v_reset,
    'total', v_total
  );
end;
$$;

comment on function public.init_user_tasks(uuid) is
  '服务端幂等初始化/按北京时间重置本人任务，返回 {ok, created, reset, total}';

revoke execute on function public.init_user_tasks(uuid) from public, anon;
grant execute on function public.init_user_tasks(uuid) to authenticated;


-- ---------------------------------------------------------------------
-- 6. 清理遗留坏函数 update_user_rewards
--    线上版本 UPDATE public.profiles ... WHERE id = target_user，而 profiles
--    主键是 username、user_id 非唯一，不存在 id 列，调用必然报错；
--    007_rls_enable_and_lockdown.sql:199-201 已确认前端无调用方并收回 EXECUTE，
--    src/utils/task.ts:119 亦标注其失效。故按任意重载全部 drop。
-- ---------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select p.oid
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'update_user_rewards'
  loop
    execute format(
      'drop function public.update_user_rewards(%s)',
      pg_get_function_identity_arguments(r.oid)
    );
  end loop;
end $$;


-- 通知 PostgREST 重载 schema 缓存
notify pgrst, 'reload schema';
