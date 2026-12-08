-- =====================================================================
-- 007_revert.sql —— 007_rls_enable_and_lockdown.sql 的回滚脚本
--
-- 仅在 007 上线后出现兼容性问题时使用。执行后恢复到 2026-12-08 之前的授权状态：
-- anon / authenticated 对 public 全部表重新拥有全部权限，11 张表关闭 RLS，
-- user_tasks_view 恢复为以 owner 身份执行。注意：那是一个不安全的状态。
-- =====================================================================

alter table public.comment_reactions  disable row level security;
alter table public.comments           disable row level security;
alter table public.post_reactions     disable row level security;
alter table public.posts              disable row level security;
alter table public.stats              disable row level security;
alter table public.task_reward_history disable row level security;
alter table public.task_types         disable row level security;
alter table public.tasks              disable row level security;
alter table public.user_activities    disable row level security;
alter table public.user_levels        disable row level security;
alter table public.user_tasks         disable row level security;

do $$
declare r record;
begin
  for r in select policyname from pg_policies where schemaname = 'public' and policyname like 'rls\_%' escape '\'
  loop
    execute format('drop policy public.%I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

alter view public.user_tasks_view set (security_invoker = off);

grant all on table
  public.posts, public.comments, public.post_reactions, public.comment_reactions,
  public.stats, public.tasks, public.task_types, public.user_levels,
  public.user_tasks, public.task_reward_history, public.user_activities,
  public.profiles, public.profiles_public, public.user_tasks_view
to anon, authenticated;

grant execute on function public.update_user_rewards(uuid, integer, integer)
  to public, anon, authenticated;

grant execute on function
  public.force_comment_approved(),
  public.guard_stats_direct_update(),
  public.guard_user_tasks_claim(),
  public.handle_new_user(),
  public.sync_post_comment_count(),
  public.check_task_reset(),
  public.update_updated_at(),
  public.handle_updated_at(),
  public.touch_updated_at()
to public, anon, authenticated;

-- 第 7 节：anon 对 posts.views 的列级放行
revoke update (views) on table public.posts from anon;
