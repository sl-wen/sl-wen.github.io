-- =====================================================================
-- 011_revert.sql  回滚 011_task_perf.sql
--
-- 执行方式：psql -1 -f sql/011_revert.sql（单事务）
--
-- 恢复内容：仅删除 011 新增的两个 SECURITY DEFINER RPC
--   * public.get_user_tasks_bootstrap(uuid)
--   * public.complete_user_login(uuid)
--   （函数的 EXECUTE 授权随函数一并移除，无需单独 revoke）
--
-- 不触碰任何数据：011 纯新增函数，未改表结构、未删行、未改 RLS/触发器，
-- 因此回滚无数据丢失风险；回滚后前端需切回原多请求路径（或回退到 010）。
--
-- 配套：末尾 notify pgrst, 'reload schema'; 刷新 PostgREST schema 缓存。
-- =====================================================================


drop function if exists public.get_user_tasks_bootstrap(uuid);
drop function if exists public.complete_user_login(uuid);


-- 通知 PostgREST 重载 schema 缓存
notify pgrst, 'reload schema';
