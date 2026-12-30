// 领奖：走服务端 RPC claim_task_reward（原子事务 + 行锁防双领）
// 迁移未执行时 RPC 不存在 → 明确报错提示，不再回退前端直写（受 guard 触发器拦截且无法防双领）
import { supabase } from './supabase-config';

export interface ClaimRewardResult {
  ok: boolean;
  coins_gained?: number;
  exp_gained?: number;
  coins?: number;
  experience?: number;
  level?: number;
  message?: string;
}

export const claimTaskRewardRpc = async (userTaskId: string): Promise<ClaimRewardResult> => {
  try {
    const { data, error } = await supabase.rpc('claim_task_reward', {
      p_usertask_id: userTaskId
    });

    if (error) {
      // RPC 不存在（迁移未跑）：PostgREST 返回 PGRST202，老版本可能返回 42883
      if (
        error.code === 'PGRST202' ||
        error.code === '42883' ||
        /Could not find the function|function.*does not exist/i.test(error.message || '')
      ) {
        return {
          ok: false,
          message: '领奖服务未部署，请联系管理员先执行数据库迁移'
        };
      }
      // 业务错误：已领取/未完成 → 原样透出
      return { ok: false, message: rpcErrorToZh(error.message) };
    }

    return { ...(data as ClaimRewardResult), ok: true };
  } catch (e) {
    return {
      ok: false,
      message: e instanceof Error ? e.message : '领取失败，请稍后再试'
    };
  }
};

const rpcErrorToZh = (msg: string): string => {
  if (/ALREADY_CLAIMED/i.test(msg)) return '该任务奖励已领取';
  if (/TASK_NOT_COMPLETED/i.test(msg)) return '任务尚未完成';
  if (/TASK_NOT_FOUND/i.test(msg)) return '任务不存在';
  if (/AUTH_REQUIRED/i.test(msg)) return '登录状态已失效，请重新登录';
  if (/TASK_CONFIG_MISSING/i.test(msg)) return '任务配置缺失';
  if (/TASK_PERIOD_EXPIRED/i.test(msg)) return '任务周期已过期，请刷新页面后重试';
  return msg;
};
