#!/usr/bin/env bash
# =====================================================================
# 002_import.sh — 从 Supabase CSV 备份全量导入本机 PostgreSQL 16 的 blog 库
#
# 源目录：/root/blog-supabase-backup-20261230/（15 个 CSV：12 public + 3 auth）
# 执行身份：root（需能读备份文件并可 su 到 postgres）
# 导入身份：postgres（表 owner，避免 anon/authenticated/blog_app 受 RLS 约束）
#
# 用法：
#   chmod +x sql/pg/002_import.sh
#   sudo bash sql/pg/002_import.sh
#
# 说明：
#   * /root 通常mode 700，postgres 无法直接读 /root 下的 CSV；
#     先把 CSV 复制到 /var/tmp/blog-import 并设 644，再以 postgres 身份 \copy。
#   * \copy 为客户端读取文件，故路径必须是执行 psql 的用户可读的绝对路径。
#   * CSV 为空即 NULL、"" 即空串（与 pg_dump --csv 一致）；
#     auth.webauthn_credentials.credential_id/public_key 的 \x<hex> 在 CSV 模式
#     下反斜杠原样传入，bytea 输入函数直接按十六进制解析，无需额外 decode。
#   * 本脚本会 TRUNCATE 15 张表后全量覆盖，并在末尾把两个 serial 序列
#     （user_tasks_usertask_id_seq / task_reward_history_task_reward_history_id_seq）
#     重置为当前最大值 + 1。
# =====================================================================
set -euo pipefail

SRC_DIR="/root/blog-supabase-backup-20261230"
WORK_DIR="/var/tmp/blog-import"
DB="blog"

if [[ ! -d "$SRC_DIR" ]]; then
  echo "ERROR: 备份目录不存在: $SRC_DIR" >&2
  exit 1
fi

if ! command -v su >/dev/null 2>&1; then
  echo "ERROR: 缺少 su 命令，请以 root 在 Linux 服务器执行" >&2
  exit 1
fi

mkdir -p "$WORK_DIR"
cp "$SRC_DIR"/*.csv "$WORK_DIR"/
chmod 755 "$WORK_DIR"
chmod 644 "$WORK_DIR"/*.csv

echo "==> 已暂存 CSV 到 $WORK_DIR（$(find "$WORK_DIR" -maxdepth 1 -name '*.csv' | wc -l) 个文件）"
echo "==> 以 postgres 身份导入 $DB ..."

su - postgres -c "psql -d ${DB} -v ON_ERROR_STOP=1 -f -" <<'SQL'
begin;

-- 全量覆盖：TRUNCATE 15 张表并重置 serial 序列
truncate table
  public.comment_reactions,
  public.comments,
  public.post_reactions,
  public.posts,
  public.profiles,
  public.stats,
  public.task_reward_history,
  public.task_types,
  public.tasks,
  public.user_activities,
  public.user_levels,
  public.user_tasks,
  auth.webauthn_credentials,
  auth.webauthn_challenges,
  auth.users
restart identity cascade;

-- 导入期间关闭 comments 上的两个 INSERT 触发器，避免重写 posts.comments_count
-- 以及强制改写 is_approved；外键约束仍保持启用
alter table public.comments disable trigger trg_sync_post_comment_count;
alter table public.comments disable trigger trg_force_comment_approved;

-- ---------- auth（3 张，先导入 users 以承载外键） ----------
\copy auth.users (instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,invited_at,confirmation_token,confirmation_sent_at,recovery_token,recovery_sent_at,email_change_token_new,email_change,email_change_sent_at,last_sign_in_at,raw_app_meta_data,raw_user_meta_data,is_super_admin,created_at,updated_at,phone,phone_confirmed_at,phone_change,phone_change_token,phone_change_sent_at,confirmed_at,email_change_token_current,email_change_confirm_status,banned_until,reauthentication_token,reauthentication_sent_at,is_sso_user,deleted_at,is_anonymous) from '/var/tmp/blog-import/auth.users.csv' with (format csv, header true)
\copy auth.webauthn_challenges (id,user_id,challenge_type,session_data,created_at,expires_at) from '/var/tmp/blog-import/auth.webauthn_challenges.csv' with (format csv, header true)
\copy auth.webauthn_credentials (id,user_id,credential_id,public_key,attestation_type,aaguid,sign_count,transports,backup_eligible,backed_up,friendly_name,created_at,updated_at,last_used_at) from '/var/tmp/blog-import/auth.webauthn_credentials.csv' with (format csv, header true)

-- ---------- public（12 张，按外键依赖顺序） ----------
\copy public.profiles (user_id,username,email,level,avatar_url,adress,last_login,experience,coins,consecutive_logins,farmdata,created_at,updated_at) from '/var/tmp/blog-import/public.profiles.csv' with (format csv, header true)
\copy public.task_types (tasktype_id,name,description) from '/var/tmp/blog-import/public.task_types.csv' with (format csv, header true)
\copy public.tasks (task_id,task_name,task_description,tasktype_id,action_type,required_count,coins_reward,exp_reward,min_level,max_level,is_active,reset_frequency) from '/var/tmp/blog-import/public.tasks.csv' with (format csv, header true)
\copy public.user_levels (level,required_exp,daily_login_coins,daily_login_exp,level_up_reward_coins,level_name,description) from '/var/tmp/blog-import/public.user_levels.csv' with (format csv, header true)
\copy public.stats (stats_id,total_views) from '/var/tmp/blog-import/public.stats.csv' with (format csv, header true)
\copy public.posts (post_id,title,content,author,user_id,tags,views,likes_count,dislikes_count,comments_count,created_at,updated_at) from '/var/tmp/blog-import/public.posts.csv' with (format csv, header true)
\copy public.comments (comment_id,post_id,user_id,parent_id,content,is_approved,likes_count,dislikes_count,created_at,updated_at) from '/var/tmp/blog-import/public.comments.csv' with (format csv, header true)
\copy public.post_reactions (reaction_id,post_id,user_id,type) from '/var/tmp/blog-import/public.post_reactions.csv' with (format csv, header true)
\copy public.comment_reactions (reaction_id,comment_id,user_id,type) from '/var/tmp/blog-import/public.comment_reactions.csv' with (format csv, header true)
\copy public.user_tasks (usertask_id,user_id,task_id,current_count,is_completed,completed_at,is_claimed,claimed_at,created_at,updated_at) from '/var/tmp/blog-import/public.user_tasks.csv' with (format csv, header true)
\copy public.task_reward_history (task_reward_history_id,user_id,task_id,experience_gained,coins_gained,claimed_at) from '/var/tmp/blog-import/public.task_reward_history.csv' with (format csv, header true)
\copy public.user_activities (activity_id,user_id,action_type,target_id,target_type,created_at) from '/var/tmp/blog-import/public.user_activities.csv' with (format csv, header true)

-- 恢复导入期间关闭的触发器
alter table public.comments enable trigger trg_sync_post_comment_count;
alter table public.comments enable trigger trg_force_comment_approved;

-- ---------- 重置 serial 序列到当前最大值 + 1 ----------
select setval('public.user_tasks_usertask_id_seq',
              coalesce((select max(usertask_id) from public.user_tasks), 0) + 1, false);
select setval('public.task_reward_history_task_reward_history_id_seq',
              coalesce((select max(task_reward_history_id) from public.task_reward_history), 0) + 1, false);

-- ---------- 导入后即时快检 ----------
select 'auth.users' as tbl, count(*) from auth.users
union all select 'auth.webauthn_credentials', count(*) from auth.webauthn_credentials
union all select 'auth.webauthn_challenges', count(*) from auth.webauthn_challenges
union all select 'public.posts', count(*) from public.posts
union all select 'public.comments', count(*) from public.comments
union all select 'public.profiles', count(*) from public.profiles
union all select 'public.tasks', count(*) from public.tasks
union all select 'public.user_tasks', count(*) from public.user_tasks
union all select 'public.task_reward_history', count(*) from public.task_reward_history
union all select 'public.post_reactions', count(*) from public.post_reactions
union all select 'public.comment_reactions', count(*) from public.comment_reactions
union all select 'public.user_activities', count(*) from public.user_activities
union all select 'public.user_levels', count(*) from public.user_levels
union all select 'public.task_types', count(*) from public.task_types
union all select 'public.stats', count(*) from public.stats
order by 1;

-- 校验 bytea 是否按十六进制正确落库（应返回 20 与 77 字节左右，非 0）
select id,
       octet_length(credential_id) as credential_bytes,
       octet_length(public_key) as public_key_bytes
from auth.webauthn_credentials;

commit;
SQL

echo "==> 导入完成。随后可用应用角色执行只读核验："
echo "    PGPASSWORD=\$(cat /root/.blog_pg_pass) psql -h 127.0.0.1 -U blog_app -d blog -v ON_ERROR_STOP=1 -f sql/pg/003_verify.sql"
