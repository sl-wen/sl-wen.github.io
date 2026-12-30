-- =====================================================================
-- 003_verify.sql — 迁移后只读核验脚本
--
-- 推荐执行（应用连接角色，验证 RLS 与 GRANT 真实生效）：
--   PGPASSWORD=$(cat /root/.blog_pg_pass) psql -h 127.0.0.1 -U blog_app -d blog \
--     -v ON_ERROR_STOP=1 -f sql/pg/003_verify.sql
-- 也可以 postgres 执行（RPC 模拟段会 SET LOCAL ROLE 到 authenticated / anon）。
--
-- 所有查询均为只读；第 6 节 RPC 模拟在显式事务中执行并以 ROLLBACK 结束，
-- 不会留下任何写入（含 set_config 与序列/计数器变化）。
-- 预期基线来自 .workbuddy/tmp/pg-backup/*.csv 与线上元数据。
-- =====================================================================

\echo '=== 0. 连接环境 ==='
select current_user,
       session_user,
       current_setting('TimeZone') as timezone,
       current_database() as db;

\echo '=== 1. 15 张表行数（与备份 CSV 行数对照，以站长 JWT 身份验证 RLS） ==='
begin;
-- auth 表仅 blog_app 可见，先以连接角色核验
select 'auth.users' as table_name, 1 as expected, count(*) as actual from auth.users
union all select 'auth.webauthn_credentials', 1, count(*) from auth.webauthn_credentials
union all select 'auth.webauthn_challenges', 1, count(*) from auth.webauthn_challenges;
select id,
       octet_length(credential_id) as credential_bytes,
       octet_length(public_key) as public_key_bytes
from auth.webauthn_credentials;
-- public 表以站长 JWT 身份核验 RLS
set local role authenticated;
select set_config('request.jwt.claim.sub', '7ce2ac44-38b0-4db2-a5e7-d258ded99611', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select 'public.comment_reactions' as table_name, 0 as expected, count(*) as actual from public.comment_reactions
union all select 'public.comments', 6, count(*) from public.comments
union all select 'public.post_reactions', 3, count(*) from public.post_reactions
union all select 'public.posts', 18, count(*) from public.posts
union all select 'public.profiles', 1, count(*) from public.profiles
union all select 'public.stats', 1, count(*) from public.stats
union all select 'public.task_reward_history', 3, count(*) from public.task_reward_history
union all select 'public.task_types', 4, count(*) from public.task_types
union all select 'public.tasks', 25, count(*) from public.tasks
union all select 'public.user_activities', 0, count(*) from public.user_activities
union all select 'public.user_levels', 11, count(*) from public.user_levels
union all select 'public.user_tasks', 25, count(*) from public.user_tasks
order by 1;

-- 序列快检
select last_value, is_called
from public.user_tasks_usertask_id_seq
union all
select last_value, is_called
from public.task_reward_history_task_reward_history_id_seq;
commit;

\echo '=== 2. 函数（应为 23 个） ==='
select count(*) as function_count,
       23 as expected
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = any (array[
    'advance_task_progress','calculate_level','check_task_reset',
    'claim_task_reward','complete_user_login','force_comment_approved',
    'get_user_tasks_bootstrap','guard_stats_direct_update',
    'guard_user_tasks_claim','handle_new_user','handle_updated_at',
    'has_created_poll_today','has_voted_on_poll','increment_post_views',
    'increment_site_views','init_user_tasks','is_user_task_due_for_reset',
    'sync_post_comment_count','task_period_start','toggle_comment_reaction',
    'toggle_post_reaction','touch_updated_at','update_updated_at'
  ]);

select p.proname,
       pg_get_function_identity_arguments(p.oid) as arguments,
       p.prosecdef as security_definer
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
order by 1, 2;

\echo '=== 3. 触发器（应为 9 个） ==='
select count(*) as trigger_count, 9 as expected
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and not t.tgisinternal;

select c.relname as table_name, t.tgname as trigger_name
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and not t.tgisinternal
order by 1, 2;

\echo '=== 4. RLS 策略（应为 21 条；12 表均启用 RLS） ==='
select count(*) as policy_count, 21 as expected
from pg_policies where schemaname = 'public';

select tablename, policyname, cmd, roles::text as roles
from pg_policies
where schemaname = 'public'
order by 1, 2;

select c.relname as table_name, c.relrowsecurity as rls_enabled
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by 1;

\echo '=== 5. 视图列（user_tasks_view 20 列 + profiles_public 4 列 = 24 列） ==='
select table_name, count(*) as column_count
from information_schema.columns
where table_schema = 'public'
  and table_name in ('user_tasks_view', 'profiles_public')
group by table_name
order by 1;

select table_name, ordinal_position, column_name, data_type
from information_schema.columns
where table_schema = 'public'
  and table_name in ('user_tasks_view', 'profiles_public')
order by table_name, ordinal_position;

select c.relname as view_name, c.reloptions
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('user_tasks_view', 'profiles_public')
order by 1;

\echo '=== 6. 关键 RPC 在模拟 JWT 下的行为（事务末尾 ROLLBACK，不留写入） ==='
begin;

-- 6.1 模拟已登录站长
set local role authenticated;
select set_config('request.jwt.claim.sub', '7ce2ac44-38b0-4db2-a5e7-d258ded99611', true);
select set_config('request.jwt.claim.role', 'authenticated', true);

-- 首次 init_user_tasks：补齐缺行 + 按 Asia/Shanghai 复位到期任务
-- 备份已是 25 条任务覆盖，正常情况下 created=0；若迁移跨日则 reset>0
select public.init_user_tasks('7ce2ac44-38b0-4db2-a5e7-d258ded99611'::uuid) as init_first;

-- 第二次调用：幂等（created=0, reset=0, total=25）
select public.init_user_tasks('7ce2ac44-38b0-4db2-a5e7-d258ded99611'::uuid) as init_second;

-- bootstrap：total=25、tasks 数组 25 条、created=0、reset=0
select r ->> 'ok' as ok,
       (r ->> 'total')::integer as bootstrap_total,
       (r ->> 'created')::integer as bootstrap_created,
       (r ->> 'reset')::integer as bootstrap_reset,
       jsonb_array_length(r -> 'tasks') as tasks_array_length
from (select public.get_user_tasks_bootstrap('7ce2ac44-38b0-4db2-a5e7-d258ded99611'::uuid) as r) t;

-- 6.2 越权：authenticated 传他人 p_user_id 应被拒（42501）
do $$
declare
  v_state text;
  v_msg text;
begin
  perform public.init_user_tasks('00000000-0000-0000-0000-000000000001'::uuid);
  raise exception 'UNEXPECTED: authenticated 越权调用 init_user_tasks 未被拒绝';
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
  if v_state = '42501' then
    raise notice 'OK: authenticated 越权 init_user_tasks 被拒 (%, %)', v_state, v_msg;
  else
    raise exception 'UNEXPECTED: 越权调用失败原因非 42501: % %', v_state, v_msg;
  end if;
end $$;

-- 6.3 匿名角色：advance_task_progress 必须被拒（42501）
set local role anon;
select set_config('request.jwt.claim.sub', null, true);
select set_config('request.jwt.claim.role', null, true);
select auth.uid() is null as anon_uid_is_null;  -- 期望 true

do $$
declare
  v_state text;
  v_msg text;
begin
  perform public.advance_task_progress(
    '7ce2ac44-38b0-4db2-a5e7-d258ded99611'::uuid, 'login', 1, false);
  raise exception 'UNEXPECTED: anon 调用 advance_task_progress 未被拒绝';
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
  if v_state = '42501' then
    raise notice 'OK: anon advance_task_progress 被拒 (%, %)', v_state, v_msg;
  else
    raise exception 'UNEXPECTED: anon 调用失败原因非 42501: % %', v_state, v_msg;
  end if;
end $$;

-- 6.4 匿名公开读 + 允许匿名调用的两个计数 RPC
select count(*) as anon_visible_posts,
       (select count(*) from public.comments where is_approved is true) as anon_visible_comments,
       (select count(*) from public.profiles_public) as anon_visible_public_profiles
from public.posts;

select public.increment_site_views() as anon_increment_site_views;

rollback;

\echo '=== 核验脚本执行结束（第 6 节写入已回滚） ==='
