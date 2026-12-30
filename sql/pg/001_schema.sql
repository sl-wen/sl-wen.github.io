-- =====================================================================
-- 001_schema.sql  —  Supabase -> 自建 PostgreSQL 16  schema 迁移
--
-- 目标库：127.0.0.1:5432 / blog（时区 UTC，已装 pgcrypto、uuid-ossp）
-- 前置兼容层已存在：角色 anon / authenticated / blog_app、schema auth、
--                   auth.uid() / auth.role()（读 request.jwt.claim.sub / role）
-- 本文件假设以 postgres（表/函数 owner）执行：
--     psql -v ON_ERROR_STOP=1 -d blog -f sql/pg/001_schema.sql
--
-- 与 Supabase 版本的差异（有意裁剪/适配）：
--   * 不迁移 pg_graphql / supabase_vault / Realtime / Storage / GoTrue 服务表；
--     只建承载外键与 WebAuthn 数据所需的 auth.users、
--     auth.webauthn_credentials、auth.webauthn_challenges。
--   * profiles.user_id 保持无唯一约束（与线上一致），故 comments /
--     post_reactions 等表的 user_id 外键指向 auth.users(id) 而非 profiles(user_id)。
--   * 其余 12 张 public 表、2 个视图、23 个函数、9 个触发器、21 条 RLS 策略
--     均按 .workbuddy/tmp/pg-backup/ 中的线上定义原样复用；
--     仅把 SQL 语言函数 task_period_start 排在 is_user_task_due_for_reset 之前
--     （PG 创建 SQL 函数时即校验依赖函数），并显式处理授权。
--   * has_created_poll_today / has_voted_on_poll 引用的 public.polls /
--     public.poll_votes 不在这 12 张表内：PL/pgSQL 函数体创建时不校验表存在，
--     故原样保留；调用这两个函数会报 relation does not exist。
--   * notify pgrst, 'reload schema' 在自建库无监听者，仅作兼容保留。
--
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS，
--      可重复执行；建议配合 -1 单事务参数。
-- =====================================================================

begin;

create schema if not exists auth;

-- ---------------------------------------------------------------------
-- 1. auth 表（按 auth.*.csv 的表头建列，兼容 GoTrue 导出列与外键引用）
-- ---------------------------------------------------------------------

create table if not exists auth.users (
  instance_id                 uuid,
  id                          uuid primary key,
  aud                         text,
  role                        text,
  email                       text,
  encrypted_password          text,
  email_confirmed_at          timestamptz,
  invited_at                  timestamptz,
  confirmation_token          text,
  confirmation_sent_at        timestamptz,
  recovery_token              text,
  recovery_sent_at            timestamptz,
  email_change_token_new      text,
  email_change                text,
  email_change_sent_at        timestamptz,
  last_sign_in_at             timestamptz,
  raw_app_meta_data           jsonb,
  raw_user_meta_data          jsonb,
  is_super_admin              boolean,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  phone                       text,
  phone_confirmed_at          timestamptz,
  phone_change                text,
  phone_change_token          text,
  phone_change_sent_at        timestamptz,
  confirmed_at                timestamptz,
  email_change_token_current  text,
  email_change_confirm_status smallint default 0,
  banned_until                timestamptz,
  reauthentication_token      text,
  reauthentication_sent_at    timestamptz,
  is_sso_user                 boolean not null default false,
  deleted_at                  timestamptz,
  is_anonymous                boolean not null default false
);

-- 注册去重：邮箱大小写不敏感唯一，约束 signupWithPassword 的 23505 判定
create unique index if not exists auth_users_email_lower_key
  on auth.users (lower(email)) where email is not null;

-- credential_id / public_key 为 bytea：CSV 中为 \x<hex> 文本，
-- CSV 模式 COPY 保留反斜杠，bytea 输入函数直接识别十六进制格式。
-- transports 为 jsonb（与 Supabase 原表一致，CSV 中的 JSON 数组可直接导入）。
create table if not exists auth.webauthn_credentials (
  id                uuid primary key,
  user_id           uuid not null references auth.users(id) on delete cascade,
  credential_id     bytea not null unique,
  public_key        bytea not null,
  attestation_type  text,
  aaguid            uuid,
  sign_count        bigint not null default 0,
  transports        jsonb not null default '[]'::jsonb,
  backup_eligible   boolean not null default false,
  backed_up         boolean not null default false,
  friendly_name     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  last_used_at      timestamptz
);

-- 兼容早期以 text 建列的环境：统一转换为 jsonb（与 Supabase 原表一致）
alter table auth.webauthn_credentials
  alter column transports type jsonb using coalesce(transports::jsonb, '[]'::jsonb);

create table if not exists auth.webauthn_challenges (
  id              uuid primary key,
  user_id         uuid references auth.users(id) on delete cascade,
  challenge_type  text,
  session_data    jsonb,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null
);

-- ---------------------------------------------------------------------
-- 2. public 12 张表（列、类型、默认值对齐 schema_columns.txt）
-- ---------------------------------------------------------------------

create table if not exists public.profiles (
  user_id            uuid references auth.users(id) on delete cascade,
  username           text primary key not null,
  email              varchar(100) default null,
  level              integer default 0,
  avatar_url         text,
  adress             text default null,
  last_login         timestamp without time zone,
  experience         integer default 0,
  coins              integer default 0,
  consecutive_logins integer default 0,
  farmdata           jsonb default null,
  created_at         timestamptz default current_timestamp,
  updated_at         timestamptz default current_timestamp
);

-- auth.ts 与 auth-context.tsx 使用 ON CONFLICT (user_id)，需非 partial 唯一索引
-- （PostgreSQL 的 ON CONFLICT inference 不会匹配带 WHERE 的 partial index）
drop index if exists public.profiles_user_id_key;
create unique index if not exists profiles_user_id_key
  on public.profiles (user_id);

create table if not exists public.task_types (
  tasktype_id  uuid primary key default uuid_generate_v4(),
  name         varchar(100) not null,
  description  text
);

create table if not exists public.tasks (
  task_id          uuid primary key default uuid_generate_v4(),
  task_name        varchar(100) not null,
  task_description text,
  tasktype_id      uuid not null references public.task_types(tasktype_id),
  action_type      text not null,
  required_count   integer not null,
  coins_reward     integer not null,
  exp_reward       integer not null,
  min_level        integer default 0,
  max_level        integer default 999,
  is_active        boolean default true,
  reset_frequency  text
);

create table if not exists public.user_levels (
  level                 integer primary key not null,
  required_exp          integer not null,
  daily_login_coins     integer not null,
  daily_login_exp       integer not null,
  level_up_reward_coins integer not null,
  level_name            varchar(50) not null,
  description           varchar(50) not null
);

create table if not exists public.stats (
  stats_id    text primary key not null,
  total_views integer default 0
);

create table if not exists public.posts (
  post_id        uuid primary key default uuid_generate_v4(),
  title          text not null,
  content        text,
  author         text default 'Admin'::text,
  user_id        uuid references auth.users(id),
  tags           text[] default '{}'::text[],
  views          integer default 0,
  likes_count    integer default 0,
  dislikes_count integer default 0,
  comments_count integer default 0,
  created_at     timestamptz default current_timestamp,
  updated_at     timestamptz default current_timestamp
);

create table if not exists public.comments (
  comment_id     uuid primary key default uuid_generate_v4(),
  post_id        uuid not null references public.posts(post_id) on delete cascade,
  user_id        uuid not null references auth.users(id),
  parent_id      uuid references public.comments(comment_id) on delete cascade,
  content        text not null,
  is_approved    boolean default true,
  likes_count    integer default 0,
  dislikes_count integer default 0,
  created_at     timestamptz default current_timestamp,
  updated_at     timestamptz default current_timestamp
);

create table if not exists public.post_reactions (
  reaction_id uuid primary key default uuid_generate_v4(),
  post_id     uuid not null references public.posts(post_id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  type        text
);

create table if not exists public.comment_reactions (
  reaction_id uuid primary key default uuid_generate_v4(),
  comment_id  uuid not null references public.comments(comment_id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  type        text
);

create table if not exists public.user_tasks (
  usertask_id   serial primary key,
  user_id       uuid references auth.users(id),
  task_id       uuid references public.tasks(task_id),
  current_count integer default 0,
  is_completed  boolean default false,
  completed_at  timestamptz,
  is_claimed    boolean default false,
  claimed_at    timestamptz,
  created_at    timestamptz default current_timestamp,
  updated_at    timestamptz default current_timestamp
);

create table if not exists public.task_reward_history (
  task_reward_history_id serial primary key,
  user_id                uuid references auth.users(id),
  task_id                uuid not null references public.tasks(task_id),
  experience_gained      integer not null default 0,
  coins_gained           integer not null default 0,
  claimed_at             timestamptz default current_timestamp
);

create table if not exists public.user_activities (
  activity_id uuid primary key default uuid_generate_v4(),
  user_id     uuid references auth.users(id),
  action_type text not null,
  target_id   text,
  target_type text,
  created_at  timestamptz default current_timestamp
);

-- 幂等补齐三个业务唯一约束（首次建表时若已内联则跳过）
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conrelid = 'public.user_tasks'::regclass
                   and conname = 'uq_user_tasks_user_task') then
    alter table public.user_tasks add constraint uq_user_tasks_user_task unique (user_id, task_id);
  end if;
  if not exists (select 1 from pg_constraint
                 where conrelid = 'public.post_reactions'::regclass
                   and conname = 'post_reactions_post_user_key') then
    alter table public.post_reactions add constraint post_reactions_post_user_key unique (post_id, user_id);
  end if;
  if not exists (select 1 from pg_constraint
                 where conrelid = 'public.comment_reactions'::regclass
                   and conname = 'comment_reactions_comment_user_key') then
    alter table public.comment_reactions add constraint comment_reactions_comment_user_key unique (comment_id, user_id);
  end if;
end $$;

-- 索引（与 003/004 迁移一致；profiles.user_id 仅普通索引、保持非唯一）
create index if not exists idx_post_reactions_post_type
  on public.post_reactions (post_id, type);
create index if not exists idx_comment_reactions_comment_type
  on public.comment_reactions (comment_id, type);
create index if not exists idx_user_tasks_user_action
  on public.user_tasks (user_id, task_id);
create index if not exists idx_tasks_action_type
  on public.tasks (action_type) where is_active;
create index if not exists idx_posts_created_desc
  on public.posts (created_at desc);
create index if not exists idx_comments_post_id
  on public.comments (post_id);
create index if not exists idx_posts_user_id
  on public.posts (user_id);
create index if not exists idx_profiles_user_id
  on public.profiles (user_id);

-- ---------------------------------------------------------------------
-- 3. 视图（按 view_user_tasks_view.sql / view_profiles_public.sql）
-- ---------------------------------------------------------------------

create or replace view public.user_tasks_view as
 select u.usertask_id,
    u.user_id,
    u.task_id,
    u.current_count,
    u.is_completed,
    u.completed_at,
    u.is_claimed,
    u.claimed_at,
    u.created_at,
    u.updated_at,
    t.task_name,
    t.task_description,
    t.tasktype_id,
    t.action_type,
    t.required_count,
    t.coins_reward,
    t.exp_reward,
    t.reset_frequency,
    p.name AS task_type_name,
    p.description AS task_type_description
   FROM public.user_tasks u
     LEFT JOIN public.tasks t ON u.task_id = t.task_id
     LEFT JOIN public.task_types p ON t.tasktype_id = p.tasktype_id;

-- 007：以调用者身份执行，使其受底层 user_tasks 的 RLS 约束
alter view public.user_tasks_view set (security_invoker = on);

create or replace view public.profiles_public as
 select user_id,
    username,
    avatar_url,
    level
   FROM public.profiles;

-- ---------------------------------------------------------------------
-- 4. 23 个函数（完整复用 functions.sql；按依赖顺序创建 SQL 语言函数）
-- ---------------------------------------------------------------------

-- 4.1 task_period_start (sql immutable)
CREATE OR REPLACE FUNCTION public.task_period_start(p_reset_frequency text, p_at timestamp with time zone)
 RETURNS date
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select case
    when p_reset_frequency = 'daily' then
      (p_at at time zone 'Asia/Shanghai')::date
    when p_reset_frequency = 'weekly' then
      date_trunc('week', (p_at at time zone 'Asia/Shanghai')::timestamp)::date
    else null
  end;
$function$
;

-- 4.2 is_user_task_due_for_reset (sql stable, 依赖 task_period_start)
CREATE OR REPLACE FUNCTION public.is_user_task_due_for_reset(p_reset_frequency text, p_last_updated_at timestamp with time zone, p_now timestamp with time zone DEFAULT now())
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select p_reset_frequency in ('daily', 'weekly')
     and p_last_updated_at is not null
     and public.task_period_start(p_reset_frequency, p_last_updated_at)
         < public.task_period_start(p_reset_frequency, p_now);
$function$
;

-- 4.3 calculate_level (sql immutable)
CREATE OR REPLACE FUNCTION public.calculate_level(p_experience integer)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE
AS $function$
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
$function$
;

-- 4.4 advance_task_progress
CREATE OR REPLACE FUNCTION public.advance_task_progress(p_user_id uuid, p_action_type text, p_increment integer DEFAULT 1, p_absolute boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

-- 4.5 check_task_reset
CREATE OR REPLACE FUNCTION public.check_task_reset()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

-- 4.6 claim_task_reward
CREATE OR REPLACE FUNCTION public.claim_task_reward(p_usertask_id integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  perform set_config('app.bypass_counter_guard', 'on', true);

  update public.user_tasks
  set is_claimed = true, claimed_at = now(), updated_at = now()
  where usertask_id = v_task.usertask_id;

  insert into public.task_reward_history (user_id, task_id, coins_gained, experience_gained, claimed_at)
  values (v_uid, v_task.task_id, v_coins_reward, v_exp_reward, now());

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
$function$
;

-- 4.7 complete_user_login
CREATE OR REPLACE FUNCTION public.complete_user_login(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

-- 4.8 force_comment_approved
CREATE OR REPLACE FUNCTION public.force_comment_approved()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  -- 评论自动通过：无论客户端传什么，落库一律 approved
  new.is_approved := true;
  return new;
end;
$function$
;

-- 4.9 get_user_tasks_bootstrap
CREATE OR REPLACE FUNCTION public.get_user_tasks_bootstrap(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

-- 4.10 guard_stats_direct_update
CREATE OR REPLACE FUNCTION public.guard_stats_direct_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if (current_setting('app.bypass_counter_guard', true) is distinct from 'on') then
    raise exception 'stats are maintained by RPC only';
  end if;
  return new;
end;
$function$
;

-- 4.11 guard_user_tasks_claim
CREATE OR REPLACE FUNCTION public.guard_user_tasks_claim()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if (current_setting('app.bypass_counter_guard', true) is distinct from 'on') then
    -- 只拦「领奖方向」：未领取 -> 已领取，必须走 claim_task_reward RPC
    -- true -> false 是每日任务重置（resetUserTask 直写），必须放行，否则重置失效
    if new.is_claimed is true and old.is_claimed is not true then
      raise exception 'claiming rewards must go through claim_task_reward RPC';
    end if;
  end if;
  return new;
end;
$function$
;

-- 4.12 handle_new_user（自建 PostgreSQL 无 GoTrue 触发器，保留函数供注册流程手工/触发器调用）
CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_email  text;
  v_name   text;
  v_suffix text := left(new.id::text, 8);
begin
  v_email := nullif(new.email, '');
  v_name  := coalesce(nullif(split_part(v_email, '@', 1), ''), 'user_' || v_suffix);

  if exists (select 1 from public.profiles where username = v_name) then
    v_name := v_name || '_' || v_suffix;
  end if;

  insert into public.profiles (user_id, username, email)
  values (new.id, v_name, v_email)
  on conflict (username) do nothing;

  return new;
end;
$function$
;

-- 4.13 handle_updated_at
CREATE OR REPLACE FUNCTION public.handle_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
declare
  v_cols text[] := array['views', 'likes_count', 'dislikes_count', 'comments_count'];
begin
  if new.updated_at is not distinct from old.updated_at
     and (to_jsonb(new) - v_cols) is not distinct from (to_jsonb(old) - v_cols) then
    return new;
  end if;
  new.updated_at := now();
  return new;
end;
$function$
;

-- 4.14 has_created_poll_today（历史遗留函数，依赖不存在的 public.polls）
CREATE OR REPLACE FUNCTION public.has_created_poll_today(p_user uuid DEFAULT NULL::uuid, p_device text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.polls
        WHERE (p_user IS NOT NULL AND user_id = p_user)
           OR (p_device IS NOT NULL AND device_id = p_device)
        AND created_at >= CURRENT_DATE
    );
END;
$function$
;

-- 4.15 has_voted_on_poll（历史遗留函数，依赖不存在的 public.poll_votes）
CREATE OR REPLACE FUNCTION public.has_voted_on_poll(p_poll integer, p_user uuid DEFAULT NULL::uuid, p_device text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.poll_votes
        WHERE poll_id = p_poll
        AND ((p_user IS NOT NULL AND user_id = p_user)
             OR (p_device IS NOT NULL AND device_id = p_device))
    );
END;
$function$
;

-- 4.16 increment_post_views
CREATE OR REPLACE FUNCTION public.increment_post_views(p_post_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_new_views integer;
begin
  perform set_config('app.bypass_counter_guard', 'on', true);
  update public.posts
  set views = coalesce(views, 0) + 1
  where post_id = p_post_id
  returning views into v_new_views;

  return coalesce(v_new_views, 0);
end;
$function$
;

-- 4.17 increment_site_views
CREATE OR REPLACE FUNCTION public.increment_site_views()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_new_views integer;
begin
  perform set_config('app.bypass_counter_guard', 'on', true);
  update public.stats
  set total_views = total_views + 1
  where stats_id = 'views'
  returning total_views into v_new_views;

  if v_new_views is null then
    insert into public.stats (stats_id, total_views)
    values ('views', 1)
    on conflict (stats_id) do update set total_views = public.stats.total_views + 1
    returning total_views into v_new_views;
  end if;

  return v_new_views;
end;
$function$
;

-- 4.18 init_user_tasks
CREATE OR REPLACE FUNCTION public.init_user_tasks(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$
;

-- 4.19 sync_post_comment_count
CREATE OR REPLACE FUNCTION public.sync_post_comment_count()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_post_id uuid;
begin
  v_post_id := coalesce(new.post_id, old.post_id);
  update public.posts p
  set comments_count = (
    select count(*) from public.comments c where c.post_id = v_post_id
  )
  where p.post_id = v_post_id;
  return null;
end;
$function$
;

-- 4.20 toggle_comment_reaction
CREATE OR REPLACE FUNCTION public.toggle_comment_reaction(p_comment_id uuid, p_user_id uuid, p_type text)
 RETURNS TABLE(reaction text, likes bigint, dislikes bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid       uuid := auth.uid();
  v_new       text;
  v_likes     bigint;
  v_dislikes  bigint;
begin
  if v_uid is null or v_uid <> p_user_id then
    raise exception 'AUTH_REQUIRED: can only toggle own reaction' using errcode = '42501';
  end if;

  if p_type not in ('like', 'dislike') then
    raise exception 'invalid reaction type' using errcode = '22023';
  end if;

  if not exists (select 1 from public.comments where comment_id = p_comment_id) then
    raise exception 'comment not found' using errcode = 'P0002';
  end if;

  delete from public.comment_reactions
   where comment_id = p_comment_id and user_id = p_user_id and type = p_type;

  if found then
    v_new := null;
  else
    insert into public.comment_reactions (comment_id, user_id, type)
    values (p_comment_id, p_user_id, p_type)
    on conflict (comment_id, user_id) do update
      set type = excluded.type;
    v_new := p_type;
  end if;

  select count(*) filter (where r.type = 'like'),
         count(*) filter (where r.type = 'dislike')
    into v_likes, v_dislikes
  from public.comment_reactions r
   where r.comment_id = p_comment_id;

  update public.comments
     set likes_count = v_likes,
         dislikes_count = v_dislikes
   where comment_id = p_comment_id;

  return query select v_new, v_likes, v_dislikes;
end;
$function$
;

-- 4.21 toggle_post_reaction
CREATE OR REPLACE FUNCTION public.toggle_post_reaction(p_post_id uuid, p_user_id uuid, p_type text)
 RETURNS TABLE(reaction text, likes bigint, dislikes bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid       uuid := auth.uid();
  v_new       text;
  v_likes     bigint;
  v_dislikes  bigint;
begin
  if v_uid is null or v_uid <> p_user_id then
    raise exception 'AUTH_REQUIRED: can only toggle own reaction' using errcode = '42501';
  end if;

  if p_type not in ('like', 'dislike') then
    raise exception 'invalid reaction type' using errcode = '22023';
  end if;

  if not exists (select 1 from public.posts where post_id = p_post_id) then
    raise exception 'post not found' using errcode = 'P0002';
  end if;

  delete from public.post_reactions
   where post_id = p_post_id and user_id = p_user_id and type = p_type;

  if found then
    v_new := null;                                   -- 取消
  else
    insert into public.post_reactions (post_id, user_id, type)
    values (p_post_id, p_user_id, p_type)
    on conflict (post_id, user_id) do update
      set type = excluded.type;                      -- 新增或切换类型
    v_new := p_type;
  end if;

  select count(*) filter (where r.type = 'like'),
         count(*) filter (where r.type = 'dislike')
    into v_likes, v_dislikes
  from public.post_reactions r
   where r.post_id = p_post_id;

  update public.posts
     set likes_count = v_likes,
         dislikes_count = v_dislikes
   where post_id = p_post_id;

  return query select v_new, v_likes, v_dislikes;
end;
$function$
;

-- 4.22 touch_updated_at
CREATE OR REPLACE FUNCTION public.touch_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
declare
  v_cols text[] := array['views', 'likes_count', 'dislikes_count', 'comments_count'];
begin
  if new.updated_at is not distinct from old.updated_at
     and (to_jsonb(new) - v_cols) is not distinct from (to_jsonb(old) - v_cols) then
    return new;
  end if;
  new.updated_at := now();
  return new;
end;
$function$
;

-- 4.23 update_updated_at
CREATE OR REPLACE FUNCTION public.update_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
declare
  v_cols text[] := array['views', 'likes_count', 'dislikes_count', 'comments_count'];
begin
  if new.updated_at is not distinct from old.updated_at
     and (to_jsonb(new) - v_cols) is not distinct from (to_jsonb(old) - v_cols) then
    return new;
  end if;
  new.updated_at := current_timestamp;
  return new;
end;
$function$
;

-- ---------------------------------------------------------------------
-- 5. 9 个触发器（与 triggers.txt 完全一致）
-- ---------------------------------------------------------------------

drop trigger if exists trg_sync_post_comment_count on public.comments;
create trigger trg_sync_post_comment_count
  after insert or delete on public.comments
  for each row execute function public.sync_post_comment_count();

drop trigger if exists trg_guard_stats on public.stats;
create trigger trg_guard_stats
  before update on public.stats
  for each row execute function public.guard_stats_direct_update();

drop trigger if exists trg_guard_user_tasks_claim on public.user_tasks;
create trigger trg_guard_user_tasks_claim
  before update on public.user_tasks
  for each row execute function public.guard_user_tasks_claim();

drop trigger if exists trigger_check_task_reset on public.user_tasks;
create trigger trigger_check_task_reset
  before update on public.user_tasks
  for each row execute function public.check_task_reset();

drop trigger if exists profiles_updated_at on public.profiles;
create trigger profiles_updated_at
  before update on public.profiles
  for each row execute function public.update_updated_at();

drop trigger if exists comments_updated_at on public.comments;
create trigger comments_updated_at
  before update on public.comments
  for each row execute function public.update_updated_at();

drop trigger if exists user_tasks_updated_at on public.user_tasks;
create trigger user_tasks_updated_at
  before update on public.user_tasks
  for each row execute function public.update_updated_at();

drop trigger if exists trg_force_comment_approved on public.comments;
create trigger trg_force_comment_approved
  before insert on public.comments
  for each row execute function public.force_comment_approved();

drop trigger if exists posts_updated_at on public.posts;
create trigger posts_updated_at
  before update on public.posts
  for each row execute function public.update_updated_at();

-- ---------------------------------------------------------------------
-- 6. 启用 12 表 RLS + 21 条策略（与 policies.txt 完全一致）
-- ---------------------------------------------------------------------

alter table public.comment_reactions    enable row level security;
alter table public.comments             enable row level security;
alter table public.post_reactions       enable row level security;
alter table public.posts                enable row level security;
alter table public.profiles             enable row level security;
alter table public.stats                enable row level security;
alter table public.task_reward_history  enable row level security;
alter table public.task_types           enable row level security;
alter table public.tasks                enable row level security;
alter table public.user_activities      enable row level security;
alter table public.user_levels          enable row level security;
alter table public.user_tasks           enable row level security;

-- profiles：线上 roles = {public}，故用 to public
drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to public using (auth.uid() = user_id);

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to public using (auth.uid() = user_id);

drop policy if exists profiles_insert_self on public.profiles;
create policy profiles_insert_self on public.profiles
  for insert to public with check (auth.uid() = user_id);

-- posts（5 条）
drop policy if exists rls_posts_read on public.posts;
create policy rls_posts_read on public.posts
  for select to anon, authenticated using (true);

drop policy if exists rls_posts_insert on public.posts;
create policy rls_posts_insert on public.posts
  for insert to authenticated with check (user_id = auth.uid());

drop policy if exists rls_posts_update on public.posts;
create policy rls_posts_update on public.posts
  for update to authenticated
  using (user_id = auth.uid() or user_id is null)
  with check (user_id = auth.uid() or user_id is null);

drop policy if exists rls_posts_delete on public.posts;
create policy rls_posts_delete on public.posts
  for delete to authenticated using (user_id = auth.uid() or user_id is null);

drop policy if exists rls_posts_views_anon on public.posts;
create policy rls_posts_views_anon on public.posts
  for update to anon using (true) with check (true);

-- comments（4 条）
drop policy if exists rls_comments_read on public.comments;
create policy rls_comments_read on public.comments
  for select to anon, authenticated
  using (is_approved is true or user_id = auth.uid());

drop policy if exists rls_comments_insert on public.comments;
create policy rls_comments_insert on public.comments
  for insert to authenticated with check (user_id = auth.uid());

drop policy if exists rls_comments_update on public.comments;
create policy rls_comments_update on public.comments
  for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists rls_comments_delete on public.comments;
create policy rls_comments_delete on public.comments
  for delete to authenticated using (user_id = auth.uid());

-- reactions（2 条）
drop policy if exists rls_post_reactions_own on public.post_reactions;
create policy rls_post_reactions_own on public.post_reactions
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists rls_comment_reactions_own on public.comment_reactions;
create policy rls_comment_reactions_own on public.comment_reactions
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 只读字典与统计（4 条）
drop policy if exists rls_stats_read on public.stats;
create policy rls_stats_read on public.stats
  for select to anon, authenticated using (true);

drop policy if exists rls_tasks_read on public.tasks;
create policy rls_tasks_read on public.tasks
  for select to anon, authenticated using (true);

drop policy if exists rls_task_types_read on public.task_types;
create policy rls_task_types_read on public.task_types
  for select to anon, authenticated using (true);

drop policy if exists rls_user_levels_read on public.user_levels;
create policy rls_user_levels_read on public.user_levels
  for select to anon, authenticated using (true);

-- 用户私有任务数据（3 条）
drop policy if exists rls_user_tasks_own on public.user_tasks;
create policy rls_user_tasks_own on public.user_tasks
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists rls_task_reward_history_own on public.task_reward_history;
create policy rls_task_reward_history_own on public.task_reward_history
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists rls_user_activities_own on public.user_activities;
create policy rls_user_activities_own on public.user_activities
  for select to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------------
-- 7. 授权对齐 sql/007_rls_enable_and_lockdown.sql + 009/010/011
--    先清列级残留权限，再按最小需要发放；RPC 显式授权。
-- ---------------------------------------------------------------------

do $$
declare r record;
begin
  for r in
    select c.table_name, c.column_name
    from information_schema.columns c
    where c.table_schema = 'public'
      and c.table_name in (
        select cl.relname from pg_class cl
        join pg_namespace n on n.oid = cl.relnamespace
        where n.nspname = 'public' and cl.relkind = 'r'
      )
  loop
    execute format('revoke all privileges (%I) on table public.%I from public, anon, authenticated, blog_app',
                   r.column_name, r.table_name);
  end loop;
end $$;

revoke all on table
  public.profiles, public.posts, public.comments,
  public.post_reactions, public.comment_reactions,
  public.stats, public.tasks, public.task_types, public.user_levels,
  public.user_tasks, public.task_reward_history, public.user_activities,
  public.user_tasks_view, public.profiles_public
from public, anon, authenticated, blog_app;

-- 公开读（anon + authenticated）
grant select on table
  public.posts, public.comments, public.stats,
  public.tasks, public.task_types, public.user_levels,
  public.profiles_public
to anon, authenticated;

-- 登录用户读写（行级可见性由上面 RLS 策略约束）
grant select, insert, update, delete on table
  public.profiles, public.posts, public.comments,
  public.post_reactions, public.comment_reactions, public.user_tasks
to authenticated;

grant select, insert on table public.task_reward_history to authenticated;
grant select on table public.user_activities to authenticated;

-- user_tasks_view：security_invoker=on，仅登录用户可读
grant select on table public.user_tasks_view to authenticated;

-- 匿名浏览量直更兼容旧前端（007 §7）：只放 views 列
grant update (views) on table public.posts to anon;

-- 函数：默认 PUBLIC EXECUTE 全部收回，再按 RPC 白名单显式授予
revoke all on all functions in schema public from public, anon, authenticated, blog_app;

-- 匿名可用的 2 个计数 RPC
grant execute on function
  public.increment_site_views(),
  public.increment_post_views(uuid)
to anon, authenticated;

-- 登录用户可用的全部业务 RPC（共 12 个可调用 RPC：
-- 2 个匿名计数 + 以下 10 个；其余 9 个为触发器函数、2 个为内部工具函数）
grant execute on function
  public.advance_task_progress(uuid, text, integer, boolean),
  public.calculate_level(integer),
  public.claim_task_reward(integer),
  public.complete_user_login(uuid),
  public.get_user_tasks_bootstrap(uuid),
  public.has_created_poll_today(uuid, text),
  public.has_voted_on_poll(integer, uuid, text),
  public.init_user_tasks(uuid),
  public.toggle_comment_reaction(uuid, uuid, text),
  public.toggle_post_reaction(uuid, uuid, text),
  public.increment_site_views(),
  public.increment_post_views(uuid)
to authenticated;

-- pgcrypto / uuid-ossp 通用函数的 EXECUTE（上面的 REVOKE ALL ON ALL FUNCTIONS 会波及扩展函数）
grant execute on function
  public.crypt(text, text),
  public.gen_salt(text),
  public.gen_salt(text, integer),
  public.uuid_generate_v4()
to blog_app, authenticated, anon;

-- auth 表：仅服务端 API 角色 blog_app 访问（浏览器不直连数据库）
grant select, insert, update, delete on table
  auth.users, auth.webauthn_credentials, auth.webauthn_challenges
to blog_app;

-- serial 序列（user_tasks / task_reward_history 等）使用权限
grant usage, select on all sequences in schema public to authenticated, blog_app;

notify pgrst, 'reload schema';

commit;
