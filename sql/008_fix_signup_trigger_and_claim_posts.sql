-- =====================================================================
-- 008  修复注册触发器 + 把无主文章归属到站长名下
-- 日期：2026-12-08
--
-- 背景
--   1) handle_new_user() 向 public.profiles.id 列写数据，但该表没有 id 列
--      （主键是 username，用户标识列是 user_id）。任何新用户注册都会在这里报 42703。
--   2) posts 表 18 行里有 17 行 user_id 为空（切库时遗留）。
--
-- 幂等：可重复执行。
-- 回滚：见 008_revert.sql
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. 注册触发器函数
--    - 改为写 user_id
--    - 用户名仍取邮箱 @ 前的部分（保持原有行为）；
--      邮箱为空（手机号 / 第三方登录）时用 user_<id 前 8 位> 代替，
--      否则 username 非空约束会让注册失败
--    - 用户名已被占用时追加用户 id 前 8 位，避免主键冲突让注册失败
--    - 固定 search_path，SECURITY DEFINER 函数的安全惯例
-- ---------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- 触发器函数不应作为 RPC 暴露给客户端（与 007 保持一致）
revoke execute on function public.handle_new_user() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. 无主文章归属到站长
--    只更新 user_id 为空的行；updated_at 保持原值（见 008 说明）。
-- ---------------------------------------------------------------------
alter table public.posts disable trigger posts_updated_at;

update public.posts
   set user_id = '7ce2ac44-38b0-4db2-a5e7-d258ded99611'::uuid
 where user_id is null;

alter table public.posts enable trigger posts_updated_at;

commit;
