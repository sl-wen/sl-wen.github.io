-- =====================================================================
-- 008 回滚：撤销「修复注册触发器」和「无主文章归属」
-- 注意：恢复旧函数会让新用户注册重新失败（42703）。只在确认需要
--       撤销时使用；通常只需要执行第 2 节。
-- =====================================================================

begin;

-- 1. 恢复 2026-12-08 之前的函数定义（已知有缺陷：引用不存在的 profiles.id）
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
as $function$
BEGIN
    INSERT INTO public.profiles (id, user_id, username, email)
    VALUES (new.id, new.id, split_part(new.email, '@', 1), new.email)
    ON CONFLICT (id) DO NOTHING;
    RETURN new;
END;
$function$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;

-- 2. 把 17 篇文章的归属撤回为空（a80aebf1-… 是迁移前就属于站长的那一篇，保持不动）
alter table public.posts disable trigger posts_updated_at;

update public.posts
   set user_id = null
 where user_id = '7ce2ac44-38b0-4db2-a5e7-d258ded99611'::uuid
   and post_id <> 'a80aebf1-3feb-46b8-9aed-2678f95d68ca'::uuid;

alter table public.posts enable trigger posts_updated_at;

commit;
