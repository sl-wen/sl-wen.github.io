-- =====================================================================
-- 007_rls_enable_and_lockdown.sql
--
-- 幂等脚本，可重复执行；可整体放进事务预演后 ROLLBACK。
--
-- 背景（2026-12-08 审计，证据见 .workbuddy/博客性能极限评估-2026-12-08.md §2.2）：
--   * public 下 12 张表有 11 张未启用 RLS，anon 角色对 posts / comments 等表拥有
--     INSERT / UPDATE / DELETE / TRUNCATE 全权，而 anon key 内联在公开 JS 中。
--   * profiles_public 与 user_tasks_view 以 owner（postgres）身份执行，可绕过底层表的 RLS；
--     其中 profiles_public 是单表可更新视图，anon 对它持有 DELETE 授权。
--   * update_user_rewards() 为 SECURITY DEFINER、无身份校验、anon 可执行。
--
-- 原则：
--   * 只收紧授权与行级可见性，不改任何业务函数的逻辑。
--   * 前端现有调用路径（src/utils/*、src/app/*）全部保留，见每个策略的注释。
--   * 未包含的数据决策（无主文章归属、注册触发器修复）不在本脚本内，单独评估。
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 清理列级遗留授权
--    comments / comment_reactions 上残留逐列授权（含 anon），统一清零，后面只按表级发放。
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
    execute format('revoke all privileges (%I) on table public.%I from anon, authenticated', r.column_name, r.table_name);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 2. 表级授权：先清零，再按最小需要发放
--
--    表                     anon        authenticated
--    posts                  SELECT      SELECT/INSERT/UPDATE/DELETE（行级归属见策略）
--    comments               SELECT      SELECT/INSERT/UPDATE/DELETE
--    post_reactions         -           SELECT/INSERT/UPDATE/DELETE
--    comment_reactions      -           SELECT/INSERT/UPDATE/DELETE
--    stats                  SELECT      SELECT（写入只经 RPC increment_site_views）
--    tasks                  SELECT      SELECT
--    task_types             SELECT      SELECT
--    user_levels            SELECT      SELECT
--    user_tasks             -           SELECT/INSERT/UPDATE/DELETE
--    task_reward_history    -           SELECT/INSERT
--    user_activities        -           SELECT
-- ---------------------------------------------------------------------
revoke all on table
  public.posts, public.comments, public.post_reactions, public.comment_reactions,
  public.stats, public.tasks, public.task_types, public.user_levels,
  public.user_tasks, public.task_reward_history, public.user_activities
from anon, authenticated;

grant select on table
  public.posts, public.comments, public.stats, public.tasks, public.task_types, public.user_levels
to anon, authenticated;

grant select, insert, update, delete on table
  public.posts, public.comments, public.post_reactions, public.comment_reactions, public.user_tasks
to authenticated;

grant select, insert on table public.task_reward_history to authenticated;
grant select on table public.task_reward_history, public.user_activities to authenticated;

-- profiles：原有 RLS 与三条策略保留；只收回 anon 的全部授权和写类的多余权限
revoke all on table public.profiles from anon, authenticated;
grant select, insert, update, delete on table public.profiles to authenticated;

-- ---------------------------------------------------------------------
-- 3. 启用行级安全（profiles 已启用，其余 11 张）
-- ---------------------------------------------------------------------
alter table public.comment_reactions  enable row level security;
alter table public.comments           enable row level security;
alter table public.post_reactions     enable row level security;
alter table public.posts              enable row level security;
alter table public.stats              enable row level security;
alter table public.task_reward_history enable row level security;
alter table public.task_types         enable row level security;
alter table public.tasks              enable row level security;
alter table public.user_activities    enable row level security;
alter table public.user_levels        enable row level security;
alter table public.user_tasks         enable row level security;

-- ---------------------------------------------------------------------
-- 4. 行级策略（幂等：先 drop 再 create）
-- ---------------------------------------------------------------------

-- posts：所有访客可读（首页 / 文章页 / 分类 / 搜索均为匿名读取）
drop policy if exists rls_posts_read on public.posts;
create policy rls_posts_read on public.posts
  for select to anon, authenticated using (true);

-- posts：发文需登录，user_id 必须是本人（post/page.tsx 以 userProfile.user_id 发文）
drop policy if exists rls_posts_insert on public.posts;
create policy rls_posts_insert on public.posts
  for insert to authenticated with check (user_id = auth.uid());

-- posts：编辑 / 删除。user_id 为空的文章是无主文章（现有 18 篇中 17 篇属于此类，
-- 来源是建站初期导入），对已登录用户保持可编辑，以免现有内容无法维护。
-- 这是有意的取舍：registered 用户可编辑无主文章。彻底收口需要先把这批文章归属到作者。
drop policy if exists rls_posts_update on public.posts;
create policy rls_posts_update on public.posts
  for update to authenticated
  using (user_id = auth.uid() or user_id is null)
  with check (user_id = auth.uid() or user_id is null);

drop policy if exists rls_posts_delete on public.posts;
create policy rls_posts_delete on public.posts
  for delete to authenticated using (user_id = auth.uid() or user_id is null);

-- comments：访客可见已通过的评论（getComments 过滤 is_approved = true）；作者可见自己的全部评论
drop policy if exists rls_comments_read on public.comments;
create policy rls_comments_read on public.comments
  for select to anon, authenticated
  using (is_approved is true or user_id = auth.uid());

-- comments：增删改仅限本人（CommentSection 以 userProfile.user_id 提交）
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

-- post_reactions / comment_reactions：主路径走 RPC toggle_*_reaction（SECURITY DEFINER）；
-- 这里放行的是 reactionService 中按 user_id 读取本人反应状态，以及 RPC 缺失时的直写回退路径。
drop policy if exists rls_post_reactions_own on public.post_reactions;
create policy rls_post_reactions_own on public.post_reactions
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists rls_comment_reactions_own on public.comment_reactions;
create policy rls_comment_reactions_own on public.comment_reactions
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- stats：访客可读总浏览量（stats.ts）；表上已有触发器拦截直改，增量只经 RPC
drop policy if exists rls_stats_read on public.stats;
create policy rls_stats_read on public.stats
  for select to anon, authenticated using (true);

-- 任务配置与等级表：只读字典
drop policy if exists rls_tasks_read on public.tasks;
create policy rls_tasks_read on public.tasks
  for select to anon, authenticated using (true);

drop policy if exists rls_task_types_read on public.task_types;
create policy rls_task_types_read on public.task_types
  for select to anon, authenticated using (true);

drop policy if exists rls_user_levels_read on public.user_levels;
create policy rls_user_levels_read on public.user_levels
  for select to anon, authenticated using (true);

-- user_tasks：本人任务进度的增删改查（task.ts 直写 + advance_task_progress RPC）
drop policy if exists rls_user_tasks_own on public.user_tasks;
create policy rls_user_tasks_own on public.user_tasks
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- task_reward_history：本人可读、可写自己的奖励记录（task.ts 领取流程直写）
drop policy if exists rls_task_reward_history_own on public.task_reward_history;
create policy rls_task_reward_history_own on public.task_reward_history
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- user_activities：目前前端未使用，仅放行本人读取
drop policy if exists rls_user_activities_own on public.user_activities;
create policy rls_user_activities_own on public.user_activities
  for select to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------------
-- 5. 视图：关闭绕过口
-- ---------------------------------------------------------------------
-- user_tasks_view：改为以调用者身份执行，使其受 user_tasks 的 RLS 约束
--   （此前 anon 可读取全部用户的任务进度）
alter view public.user_tasks_view set (security_invoker = on);
revoke all on table public.user_tasks_view from anon, authenticated;
grant select on table public.user_tasks_view to authenticated;

-- profiles_public：保持以 owner 身份执行（评论区访客要看到作者昵称 / 头像 / 等级，
-- 而它只投影 4 个公开列）；收回写类授权，避免经视图改动 profiles
revoke insert, update, delete, truncate, trigger, references on table public.profiles_public
  from anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. 函数：收回不应由客户端调用的 EXECUTE
-- ---------------------------------------------------------------------
-- update_user_rewards：任意给指定用户加币 / 加经验，无身份校验，前端未使用
revoke execute on function public.update_user_rewards(uuid, integer, integer)
  from public, anon, authenticated;

-- 触发器函数：只应由触发器调用，不需要作为 RPC 暴露
revoke execute on function
  public.force_comment_approved(),
  public.guard_stats_direct_update(),
  public.guard_user_tasks_claim(),
  public.handle_new_user(),
  public.sync_post_comment_count(),
  public.check_task_reset(),
  public.update_updated_at(),
  public.handle_updated_at(),
  public.touch_updated_at()
from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 7. 兼容线上正在运行的旧版前端
--    2026-12-08 核实：线上构建产物里的客户端 JS 并不调用 increment_post_views，
--    而是由匿名访客读出浏览量后直接 PATCH posts.views。第 2 节收走 anon 的 UPDATE
--    会让匿名浏览不再计数。这里只放行 anon 对 views 这一列的更新（列级授权），
--    其余列对 anon 仍然不可写。部署了带 RPC 的新前端之后，这一节可以删除。
-- ---------------------------------------------------------------------
grant update (views) on table public.posts to anon;

drop policy if exists rls_posts_views_anon on public.posts;
create policy rls_posts_views_anon on public.posts
  for update to anon using (true) with check (true);
