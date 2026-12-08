-- =====================================================================
-- 009  点赞/点踩的正确性修复
-- 日期：2026-12-08
--
-- 背景（证据见 .workbuddy/博客性能极限评估-2026-12-08.md §9）
--   1) posts.likes_count 合计 8，post_reactions 实际只有 1 条；6 篇文章的
--      likes_count 没有对应的点赞记录（切库遗留）。comments 有 2 行同样情况。
--   2) toggle_post_reaction / toggle_comment_reaction 是 SECURITY DEFINER，
--      不校验调用者，anon 也能执行：任何人拿到公开的 anon key 就能替任意
--      user_id 点赞/取消。
--   3) post_reactions / comment_reactions 没有 (目标, user_id) 唯一约束；
--      RPC 用 select into 取单行，一旦出现重复行就报错。
--
-- 附带修复
--   4) posts / comments 上的 updated_at 触发器对任何 UPDATE 都生效，
--      浏览量、点赞数、评论数这类计数变化也会改写"更新时间"。
--      改为：只有计数列变化时不动 updated_at。
--
-- 幂等：可重复执行。本文件不含 begin/commit，执行时用 psql -1 包成单事务。
-- 回滚：见 009_revert.sql
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 唯一约束（先确认没有重复行，有则中止，不做自动去重）
-- ---------------------------------------------------------------------
do $$
begin
  if exists (select 1 from public.post_reactions group by post_id, user_id having count(*) > 1) then
    raise exception 'post_reactions 存在重复的 (post_id, user_id)，请先人工核对';
  end if;
  if exists (select 1 from public.comment_reactions group by comment_id, user_id having count(*) > 1) then
    raise exception 'comment_reactions 存在重复的 (comment_id, user_id)，请先人工核对';
  end if;

  if not exists (select 1 from pg_constraint where conname = 'post_reactions_post_user_key') then
    alter table public.post_reactions
      add constraint post_reactions_post_user_key unique (post_id, user_id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'comment_reactions_comment_user_key') then
    alter table public.comment_reactions
      add constraint comment_reactions_comment_user_key unique (comment_id, user_id);
  end if;
end $$;

-- 唯一约束对 NULL 不生效，两列必须非空（当前数据无 NULL）
alter table public.post_reactions    alter column post_id    set not null;
alter table public.post_reactions    alter column user_id    set not null;
alter table public.comment_reactions alter column comment_id set not null;
alter table public.comment_reactions alter column user_id    set not null;

-- ---------------------------------------------------------------------
-- 2. toggle_post_reaction：校验调用者 + 并发安全的切换 + 权威计数
--    * 调用者 JWT 里的 uid 必须存在且等于 p_user_id
--    * 再点同类型 = 取消；否则 insert ... on conflict（两人同时首次点赞不会撞唯一约束）
-- ---------------------------------------------------------------------
create or replace function public.toggle_post_reaction(p_post_id uuid, p_user_id uuid, p_type text)
returns table(reaction text, likes bigint, dislikes bigint)
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

comment on function public.toggle_post_reaction(uuid, uuid, text) is '本人切换对文章的赞/踩（JWT 必须等于 p_user_id），返回权威计数';

-- 仅登录用户可执行；匿名一律拒绝
revoke execute on function public.toggle_post_reaction(uuid, uuid, text) from public, anon;
grant  execute on function public.toggle_post_reaction(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- 3. toggle_comment_reaction：同上
-- ---------------------------------------------------------------------
create or replace function public.toggle_comment_reaction(p_comment_id uuid, p_user_id uuid, p_type text)
returns table(reaction text, likes bigint, dislikes bigint)
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

comment on function public.toggle_comment_reaction(uuid, uuid, text) is '本人切换对评论的赞/踩（JWT 必须等于 p_user_id），返回权威计数';

revoke execute on function public.toggle_comment_reaction(uuid, uuid, text) from public, anon;
grant  execute on function public.toggle_comment_reaction(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- 4. updated_at 触发器：只有计数列变化时不算"内容更新"
--    三个同义的触发器函数统一加同样的判断；updated_at 由调用方显式改写、
--    或除计数列外还有别的列变化时，仍然刷新。
-- ---------------------------------------------------------------------
create or replace function public.update_updated_at()
returns trigger
language plpgsql
as $$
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
$$;

create or replace function public.handle_updated_at()
returns trigger
language plpgsql
as $$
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
$$;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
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
$$;

-- 这三个函数只应由触发器调用，不作为 RPC 暴露（与 007/008 一致）
revoke execute on function public.update_updated_at()  from public, anon, authenticated;
revoke execute on function public.handle_updated_at()  from public, anon, authenticated;
revoke execute on function public.touch_updated_at()  from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. 计数回填：以反应表为准
--    posts.updated_at 不会因此变化（第 4 节生效后，计数列变化不触发刷新）
-- ---------------------------------------------------------------------
update public.posts p
   set likes_count    = coalesce((select count(*) from public.post_reactions r where r.post_id = p.post_id and r.type = 'like'), 0),
       dislikes_count = coalesce((select count(*) from public.post_reactions r where r.post_id = p.post_id and r.type = 'dislike'), 0)
 where p.likes_count    is distinct from coalesce((select count(*) from public.post_reactions r where r.post_id = p.post_id and r.type = 'like'), 0)
    or p.dislikes_count is distinct from coalesce((select count(*) from public.post_reactions r where r.post_id = p.post_id and r.type = 'dislike'), 0);

update public.comments c
   set likes_count    = coalesce((select count(*) from public.comment_reactions r where r.comment_id = c.comment_id and r.type = 'like'), 0),
       dislikes_count = coalesce((select count(*) from public.comment_reactions r where r.comment_id = c.comment_id and r.type = 'dislike'), 0)
 where c.likes_count    is distinct from coalesce((select count(*) from public.comment_reactions r where r.comment_id = c.comment_id and r.type = 'like'), 0)
    or c.dislikes_count is distinct from coalesce((select count(*) from public.comment_reactions r where r.comment_id = c.comment_id and r.type = 'dislike'), 0);

-- 让 PostgREST 重新加载函数签名与权限
notify pgrst, 'reload schema';
