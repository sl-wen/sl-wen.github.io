-- =====================================================================
-- 010_revert.sql  回滚 010_task_system_fix.sql
--
-- 执行方式：psql -1 -f sql/010_revert.sql（单事务）
--
-- 恢复内容：
--   * 删除新增 RPC public.init_user_tasks(uuid) 及周期辅助函数
--     public.task_period_start / public.is_user_task_due_for_reset
--   * 恢复 advance_task_progress 的旧定义（004_new_project_rpc.sql:353-396）
--     并恢复 anon, authenticated 的 EXECUTE 授权
--   * 恢复 check_task_reset 的旧定义（init.sql:260-311，UTC CURRENT_DATE 判定）
--   * 删除唯一约束 uq_user_tasks_user_task
--
-- 无法自动恢复的内容（重要）：
--   010 按优先级删除了 250 条重复 user_tasks 行（275 -> 25），本脚本无法
--   还原这些已删除的行。如需完整回滚数据，必须先从执行 010 前的备份导入，
--   例如（核对备份文件内容后再执行）：
--     psql "$SUPABASE_DB_URL" -c "truncate public.user_tasks;"
--     psql "$SUPABASE_DB_URL" -f blog-db-backup-before-010.sql
--   或仅从备份的 user_tasks INSERT 语句中筛出被删的 usertask_id 重新插入。
--   回滚唯一约束后请重新检查重复行数量。
--
-- 注意：
--   * 本脚本会重新打开「匿名可推进任意用户进度」的越权漏洞，以及
--     「跨日首次累加被触发器清零」的缺陷，仅限应急回滚。
--   * 010 已删除的坏函数 public.update_user_rewards 不在本脚本中重建
--     （该函数引用不存在的 profiles.id，且 007 已确认前端无调用方）。
--   * 若后续需要再跑 007_revert.sql，其中对 update_user_rewards 的 GRANT
--     会因函数已不存在而失败，需先按备份恢复该函数或删去该 GRANT 行。
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. 删除唯一约束（重复行不会自动恢复，见文件头说明）
-- ---------------------------------------------------------------------
alter table public.user_tasks drop constraint if exists uq_user_tasks_user_task;


-- ---------------------------------------------------------------------
-- 2. 恢复 check_task_reset 旧定义（UTC CURRENT_DATE / OLD.updated_at 判定）
--    仅补显式 search_path 与表名 schema 限定，逻辑与 init.sql:260-311 一致。
-- ---------------------------------------------------------------------
create or replace function public.check_task_reset()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  task_reset_frequency TEXT;
  last_update_date DATE;
  v_current_date DATE := CURRENT_DATE;
  days_since_update INTEGER;
  last_day_of_week INTEGER;
BEGIN
  -- 获取任务的重置频率
  SELECT reset_frequency INTO task_reset_frequency
  FROM public.tasks
  WHERE task_id = NEW.task_id;

  -- 如果是首次创建记录，不需要重置
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  -- 获取上次更新日期
  last_update_date := DATE(OLD.updated_at);

  -- 根据重置频率检查是否需要重置
  IF task_reset_frequency = 'daily' THEN
    IF last_update_date < v_current_date THEN
      NEW.current_count := 0;
      NEW.is_completed := false;
      NEW.is_claimed := false;
      NEW.completed_at := NULL;
      NEW.claimed_at := NULL;
    END IF;
  ELSIF task_reset_frequency = 'weekly' THEN
    days_since_update := v_current_date - last_update_date;
    last_day_of_week := EXTRACT(DOW FROM last_update_date)::integer;
    IF last_day_of_week = 0 THEN last_day_of_week := 7; END IF;
    IF days_since_update >= (8 - last_day_of_week) THEN
      NEW.current_count := 0;
      NEW.is_completed := false;
      NEW.is_claimed := false;
      NEW.completed_at := NULL;
      NEW.claimed_at := NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

comment on function public.check_task_reset() is null;


-- ---------------------------------------------------------------------
-- 3. 恢复 advance_task_progress 旧定义（004_new_project_rpc.sql:353-396）
--    含旧的「auth.uid() is not null and auth.uid() <> p_user_id」校验与
--    anon 授权；恢复后匿名可推进任意用户进度（不安全，仅回滚用）。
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
  v_updated_count integer := 0;
begin
  if auth.uid() is not null and auth.uid() <> p_user_id then
    raise exception 'AUTH_REQUIRED: can only advance own tasks' using errcode = '42501';
  end if;

  perform set_config('app.bypass_counter_guard', 'on', true);

  with matched as (
    select ut.usertask_id
    from public.user_tasks ut
    join public.tasks t on t.task_id = ut.task_id
    where ut.user_id = p_user_id
      and t.action_type = p_action_type
      and ut.is_claimed = false
    for update
  )
  update public.user_tasks ut
  set current_count = case
        when p_absolute then least(p_increment, t.required_count)
        else least(ut.current_count + p_increment, t.required_count)
      end,
      updated_at = now()
  from matched m, public.tasks t
  where ut.usertask_id = m.usertask_id
    and t.task_id = ut.task_id;

  get diagnostics v_updated_count = row_count;

  return jsonb_build_object('ok', true, 'updated', v_updated_count);
end;
$$;

comment on function public.advance_task_progress(uuid, text, integer, boolean) is
  '原子推进任务进度：行锁+min 钳制';

revoke execute on function public.advance_task_progress(uuid, text, integer, boolean) from public;
grant execute on function public.advance_task_progress(uuid, text, integer, boolean) to anon, authenticated;


-- ---------------------------------------------------------------------
-- 4. 删除 010 新增的 RPC 与周期辅助函数
-- ---------------------------------------------------------------------
drop function if exists public.init_user_tasks(uuid);
drop function if exists public.is_user_task_due_for_reset(text, timestamptz, timestamptz);
drop function if exists public.task_period_start(text, timestamptz);


notify pgrst, 'reload schema';
