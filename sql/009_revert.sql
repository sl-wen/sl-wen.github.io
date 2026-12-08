-- =====================================================================
-- 009_revert.sql  回滚 009_reaction_integrity.sql
--
-- 恢复内容
--   * toggle_post_reaction / toggle_comment_reaction 回到 009 之前的定义
--     （不校验调用者、anon 可执行、select into 取单行）
--   * 三个 updated_at 触发器函数回到"任何 UPDATE 都刷新"
--   * 删除唯一约束
--   * 计数：009 以反应表为准回填。回滚后如需恢复 009 之前的数字，
--     从执行 009 前的备份导入（服务器 /root/blog-db-backup-<时间>-009/）：
--       posts_counts.csv      列：post_id,likes_count,dislikes_count,updated_at
--       comments_counts.csv   列：comment_id,likes_count,dislikes_count
--     导入示例（核对后再执行）：
--       update public.posts p set likes_count = b.likes_count, dislikes_count = b.dislikes_count
--         from (select * from pg_temp.posts_counts) b where b.post_id = p.post_id;
--
-- 注意：回滚会把"匿名可替任意用户点赞"这个口子重新打开，仅在必要时使用。
-- 执行方式：psql -1 -f 009_revert.sql
-- =====================================================================

create or replace function public.toggle_post_reaction(p_post_id uuid, p_user_id uuid, p_type text)
returns table(reaction text, likes bigint, dislikes bigint)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_existing record;
  v_new_reaction text;
begin
  if p_type not in ('like', 'dislike') then
    raise exception 'invalid reaction type';
  end if;

  if not exists (select 1 from public.posts where post_id = p_post_id) then
    raise exception 'post not found';
  end if;

  perform set_config('app.bypass_counter_guard', 'on', true);

  select reaction_id, type into v_existing
  from public.post_reactions
  where post_id = p_post_id and user_id = p_user_id
  for update;

  if found and v_existing.type = p_type then
    delete from public.post_reactions where reaction_id = v_existing.reaction_id;
    v_new_reaction := null;
  elsif found then
    update public.post_reactions set type = p_type
    where reaction_id = v_existing.reaction_id;
    v_new_reaction := p_type;
  else
    insert into public.post_reactions (post_id, user_id, type)
    values (p_post_id, p_user_id, p_type);
    v_new_reaction := p_type;
  end if;

  update public.posts p
  set likes_count = (select count(*) from public.post_reactions r where r.post_id = p_post_id and r.type = 'like'),
      dislikes_count = (select count(*) from public.post_reactions r where r.post_id = p_post_id and r.type = 'dislike')
  where p.post_id = p_post_id;

  return query
  select v_new_reaction,
         (select count(*) from public.post_reactions r where r.post_id = p_post_id and r.type = 'like'),
         (select count(*) from public.post_reactions r where r.post_id = p_post_id and r.type = 'dislike');
end;
$function$;

grant execute on function public.toggle_post_reaction(uuid, uuid, text) to anon, authenticated;
grant execute on function public.toggle_post_reaction(uuid, uuid, text) to public;

create or replace function public.toggle_comment_reaction(p_comment_id uuid, p_user_id uuid, p_type text)
returns table(reaction text, likes bigint, dislikes bigint)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_existing record;
  v_new_reaction text;
begin
  if p_type not in ('like', 'dislike') then
    raise exception 'invalid reaction type';
  end if;

  if not exists (select 1 from public.comments where comment_id = p_comment_id) then
    raise exception 'comment not found';
  end if;

  perform set_config('app.bypass_counter_guard', 'on', true);

  select reaction_id, type into v_existing
  from public.comment_reactions
  where comment_id = p_comment_id and user_id = p_user_id
  for update;

  if found and v_existing.type = p_type then
    delete from public.comment_reactions where reaction_id = v_existing.reaction_id;
    v_new_reaction := null;
  elsif found then
    update public.comment_reactions set type = p_type
    where reaction_id = v_existing.reaction_id;
    v_new_reaction := p_type;
  else
    insert into public.comment_reactions (comment_id, user_id, type)
    values (p_comment_id, p_user_id, p_type);
    v_new_reaction := p_type;
  end if;

  update public.comments c
  set likes_count = (select count(*) from public.comment_reactions r where r.comment_id = p_comment_id and r.type = 'like'),
      dislikes_count = (select count(*) from public.comment_reactions r where r.comment_id = p_comment_id and r.type = 'dislike')
  where c.comment_id = p_comment_id;

  return query
  select v_new_reaction,
         (select count(*) from public.comment_reactions r where r.comment_id = p_comment_id and r.type = 'like'),
         (select count(*) from public.comment_reactions r where r.comment_id = p_comment_id and r.type = 'dislike');
end;
$function$;

grant execute on function public.toggle_comment_reaction(uuid, uuid, text) to anon, authenticated;
grant execute on function public.toggle_comment_reaction(uuid, uuid, text) to public;

create or replace function public.update_updated_at()
returns trigger
language plpgsql
as $function$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$function$;

create or replace function public.handle_updated_at()
returns trigger
language plpgsql
as $function$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$function$;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $function$
begin
    new.updated_at = now();
    return new;
end;
$function$;

alter table public.post_reactions    drop constraint if exists post_reactions_post_user_key;
alter table public.comment_reactions drop constraint if exists comment_reactions_comment_user_key;

notify pgrst, 'reload schema';
