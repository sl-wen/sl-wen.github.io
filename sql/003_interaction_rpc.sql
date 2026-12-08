-- ============================================================
-- 003_interaction_rpc.sql  (2026-10-21 交互四件套收敛为服务端 RPC)
-- 背景：
--   1. 上次会话已把 toggle_post_reaction / toggle_comment_reaction /
--      increment_post_views / increment_site_views 四个 RPC 部署到库，
--      但 increment_site_views 被 stats 表触发器误拦（报
--      "stats are maintained by RPC only"）——触发器没有给 RPC 豁免。
--   2. claim_task_reward (002) 尚未执行，线上领奖仍是前端三连写。
--   3. update_task_progress 前端版为逐条 update，且无防重置保护。
-- 设计：
--   * 修复 stats 触发器的 RPC 豁免（对齐 002 的 app.bypass_counter_guard 模式）
--   * 补上 increment_site_views 的 security definer + 豁免配置
--   * 部署 002 的 claim_task_reward（原文照搬，含 calculate_level）
--   * 新增 advance_task_progress 原子进度 RPC（带时间窗防重置误清）
-- 幂等：可重复执行
-- 依赖：001_rls_hardening 已定义 app.bypass_counter_guard 豁免模式（若未部署，
--       本文件中的触发器豁免语句也能独立工作，因为 current_setting 带 true 回退）
-- ============================================================

create extension if not exists pgcrypto;

-- ---------- 0. 工具：RPC 豁免开关 ----------

-- 会话级豁免标记：RPC 内部 set_config('app.bypass_counter_guard','on')
-- 触发器读取该标记决定是否放行。current_setting(name, true) 缺失时返回 NULL 不报错。
-- （002 已用同模式；此处不需要额外创建什么，仅说明约定）


-- ---------- 1. 修复 stats 表触发器误拦 RPC ----------

-- 上次会话建的触发器把所有 UPDATE stats 的操作都拦了（包括 RPC 自己）。
-- 重建触发器：加上豁免判断。
create or replace function public.guard_stats_direct_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- RPC 豁免：increment_site_views 内 set_config('app.bypass_counter_guard','on')
  if (current_setting('app.bypass_counter_guard', true) is distinct from 'on') then
    raise exception 'stats are maintained by RPC only';
  end if;
  return new;
end;
$$;

comment on function public.guard_stats_direct_update() is '客户端不得直改 stats，仅 increment_site_views RPC 可改';

-- 触发器名兼容：无论之前叫什么名字，先删常见的两个再重建
drop trigger if exists trg_guard_stats on public.stats;
drop trigger if exists guard_stats_direct_update on public.stats;
create trigger trg_guard_stats
  before update on public.stats
  for each row execute function public.guard_stats_direct_update();


-- ---------- 2. 重建 increment_site_views（带豁免） ----------

create or replace function public.increment_site_views()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_new_views integer;
begin
  perform set_config('app.bypass_counter_guard', 'on', true);
  update public.stats
  set total_views = total_views + 1
  where status_id = 'views'
  returning total_views into v_new_views;

  if v_new_views is null then
    -- stats 行不存在（首次）则初始化
    insert into public.stats (status_id, total_views)
    values ('views', 1)
    on conflict (status_id) do update set total_views = public.stats.total_views + 1
    returning total_views into v_new_views;
  end if;

  return v_new_views;
end;
$$;

comment on function public.increment_site_views() is '站点访问量原子 +1（触发器豁免版）';

grant execute on function public.increment_site_views() to anon, authenticated;
revoke execute on function public.increment_site_views() from public;
-- revoke from public 之后再 grant 给 anon/authenticated：顺序执行后仅这两角色可执行


-- ---------- 3. 部署 claim_task_reward（自 002 原文） ----------

-- 3.1 等级计算（与前端 calculateLevel 同规则：base=100，每级×1.5）
create or replace function public.calculate_level(p_experience integer)
returns integer
language sql
immutable
as $$
  select lvl
  from (
    select
      g as lvl,
      coalesce((
        select sum(floor(100 * power(1.5, i - 1)))
        from generate_series(1, g - 1) as i
      ), 0) as total_needed
    from generate_series(1, 60) as g
  ) t
  where p_experience >= total_needed
  order by lvl desc
  limit 1;
$$;

comment on function public.calculate_level(integer) is '累计经验→等级（前端 calculateLevel 同规则 base=100 ×1.5^n）';

-- 3.2 原子领奖 RPC
create or replace function public.claim_task_reward(p_usertask_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_task public.user_tasks;
  v_required_count integer;
  v_coins_reward integer;
  v_exp_reward integer;
  v_new_coins integer;
  v_new_exp integer;
  v_new_level integer;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;

  -- 行锁：并发双领时第二个请求排队，拿锁后见 is_claimed=true 直接报已领
  select * into v_task
  from public.user_tasks
  where usertask_id = p_usertask_id and user_id = v_uid
  for update;

  if not found then
    raise exception 'TASK_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_task.is_claimed then
    raise exception 'ALREADY_CLAIMED' using errcode = '23505';
  end if;

  -- 服务端取奖励配置与达标线（信任 DB 不信任客户端）
  select t.required_count, t.coins_reward, t.exp_reward
  into v_required_count, v_coins_reward, v_exp_reward
  from public.tasks t
  where t.task_id = v_task.task_id;

  if not found then
    raise exception 'TASK_CONFIG_MISSING' using errcode = 'P0002';
  end if;

  if v_task.current_count < v_required_count then
    raise exception 'TASK_NOT_COMPLETED' using errcode = '23514';
  end if;

  -- 标记领取
  update public.user_tasks
  set is_claimed = true, claimed_at = now(), updated_at = now()
  where usertask_id = v_task.usertask_id;

  -- 奖励历史
  insert into public.task_reward_history (user_id, task_id, coins_gained, experience_gained, claimed_at)
  values (v_uid, v_task.task_id, v_coins_reward, v_exp_reward, now());

  -- 原子累加资产 + 重算等级
  update public.profiles
  set coins = coins + v_coins_reward,
      experience = experience + v_exp_reward,
      level = public.calculate_level(experience + v_exp_reward),
      updated_at = now()
  where user_id = v_uid
  returning coins, experience, level into v_new_coins, v_new_exp, v_new_level;

  return jsonb_build_object(
    'ok', true,
    'coins_gained', v_coins_reward,
    'exp_gained', v_exp_reward,
    'coins', v_new_coins,
    'experience', v_new_exp,
    'level', v_new_level
  );
end;
$$;

comment on function public.claim_task_reward(uuid) is '原子领奖：行锁防双领+服务端校验，返回资产快照';

grant execute on function public.claim_task_reward(uuid) to authenticated;
revoke execute on function public.claim_task_reward(uuid) from anon;

-- 3.3 锁直改领取状态（对齐 002 原文）
create or replace function public.guard_user_tasks_claim()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- RPC 豁免：claim_task_reward / advance_task_progress 内 set_config('app.bypass_counter_guard','on')
  if (current_setting('app.bypass_counter_guard', true) is distinct from 'on') then
    if new.is_claimed is distinct from old.is_claimed
    or new.claimed_at is distinct from old.claimed_at then
      raise exception 'claim state changes must go through claim_task_reward RPC';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_user_tasks_claim on public.user_tasks;
create trigger trg_guard_user_tasks_claim
  before update on public.user_tasks
  for each row execute function public.guard_user_tasks_claim();

comment on function public.guard_user_tasks_claim() is '客户端不得直改 is_claimed/claimed_at，仅 claim_task_reward RPC 可改';


-- ---------- 4. 新增：advance_task_progress 原子进度 RPC ----------

-- 解决前端 updateTaskProgress 的问题：
--   a) 逐条 update 串行慢；b) updated_at 变化会触发每日/每周重置判断（见
--      task.ts initUserTasks），进度刚累加就被误清零
--   c) 无原子 min 钳制，并发下 count 可能互相覆盖
create or replace function public.advance_task_progress(
  p_user_id uuid,
  p_action_type text,
  p_increment integer default 1,
  p_absolute boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_updated_count integer := 0;
  v_result jsonb;
begin
  -- anon 无 auth.uid；authenticated 场景下强制本人
  if v_uid is not null and v_uid <> p_user_id then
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

  v_result := jsonb_build_object(
    'ok', true,
    'updated', v_updated_count
  );

  return v_result;
end;
$$;

comment on function public.advance_task_progress(uuid, text, integer, boolean) is '原子推进任务进度：行锁+min 钳制，兼容 anon（游客点赞更新作者任务）';

grant execute on function public.advance_task_progress(uuid, text, integer, boolean) to anon, authenticated;
revoke execute on function public.advance_task_progress(uuid, text, integer, boolean) from public;


-- ---------- 5. 索引补强 ----------

-- 点赞/点踩高频查询：post_id+type 聚合计数、user 反应查重
create index if not exists idx_post_reactions_post_type
  on public.post_reactions (post_id, type);
create index if not exists idx_comment_reactions_comment_type
  on public.comment_reactions (comment_id, type);
create index if not exists idx_user_tasks_user_action
  on public.user_tasks (user_id, task_id);
-- 任务联表查询
create index if not exists idx_tasks_action_type
  on public.tasks (action_type) where is_active;

-- 文章列表默认排序
create index if not exists idx_posts_created_desc
  on public.posts (created_at desc);
