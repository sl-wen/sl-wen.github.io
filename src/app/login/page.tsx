'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import type { User } from '@supabase/supabase-js';
import { supabase } from '@/utils/supabase-config';
import { useAuth, type UserProfile } from '@/utils/auth-context';
import {
  updateProfileLastLogin,
  getConsecutiveLogins,
  isFirstLoginOfDay,
  updateTaskProgress,
  cacheUserTasks,
  type TaskProgress
} from '@/utils/task';

interface CompleteLoginRpcResult {
  ok?: boolean;
  profile?: Partial<UserProfile> | null;
  first_today?: boolean;
  consecutive_logins?: number;
  tasks?: TaskProgress[];
}

const isRpcMissingError = (error: { code?: string; message?: string } | null | undefined): boolean =>
  !!error && (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    /Could not find the function|function.*does not exist/i.test(error.message || '')
  );



export default function LoginPage() {
  const [isLogin, setIsLogin] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [message, setMessage] = useState('');
  const [messageType, setMessageType] = useState<'info' | 'success' | 'warning' | 'error'>('info');
  const router = useRouter();
  const { userProfile, refreshProfile, applyProfileSnapshot } = useAuth();

  // 检查用户是否已经登录，如果已登录则跳转到首页
  useEffect(() => {
    if (userProfile) {
      router.replace('/');
    }
  }, [userProfile, router]);

  // WebAuthn 需要安全上下文与平台认证器；服务端渲染时不支持，避免 hydration 不一致
  useEffect(() => {
    setPasskeySupported(
      typeof window !== 'undefined' &&
        typeof window.PublicKeyCredential !== 'undefined' &&
        typeof navigator.credentials?.get === 'function'
    );
  }, []);

  // 旧链路：RPC 未部署时保留原有签到/连续登录/每日任务/资料刷新流程
  const completeLoginLegacy = useCallback(
    async (user: User) => {
      const { data: freshProfile } = await supabase
        .from('profiles')
        .select('last_login, consecutive_logins')
        .eq('user_id', user.id)
        .maybeSingle();

      const consecutive_login_days = getConsecutiveLogins(
        freshProfile?.last_login ?? null,
        freshProfile?.consecutive_logins ?? 0
      );
      const isFirstToday = isFirstLoginOfDay(freshProfile?.last_login ?? null);

      await updateProfileLastLogin(user.id, consecutive_login_days);

      if (isFirstToday) {
        updateTaskProgress(user.id, 'login', 1).catch((e) => console.error('login task error:', e));
        updateTaskProgress(user.id, 'consecutive_login', consecutive_login_days, true).catch((e) =>
          console.error('consecutive task error:', e)
        );
      }

      await refreshProfile();
    },
    [refreshProfile]
  );

  // 邮箱密码与通行密钥登录共用：一次 RPC 完成签到/连续登录/任务推进/资料更新
  const completeLogin = useCallback(
    async (user: User) => {
      const { data, error } = await supabase.rpc('complete_user_login', {
        p_user_id: user.id
      });

      if (error) {
        if (!isRpcMissingError(error)) {
          console.error('complete_user_login RPC failed:', error.message);
        }
        await completeLoginLegacy(user);
        return;
      }

      const result = data as CompleteLoginRpcResult | null;
      if (result?.ok && result.profile) {
        applyProfileSnapshot({ ...result.profile, user_id: user.id });
        // 登录 RPC 已顺带返回最新任务列表，写入缓存使首次打开任务页瞬时命中
        if (Array.isArray(result.tasks) && result.tasks.length > 0) {
          cacheUserTasks(user.id, result.tasks);
        }
        return;
      }

      await completeLoginLegacy(user);
    },
    [applyProfileSnapshot, completeLoginLegacy]
  );

  const handlePasskeyLogin = async () => {
    setPasskeyLoading(true);
    setMessage('');

    try {
      const { data, error } = await supabase.auth.signInWithPasskey();
      if (error) throw error;
      if (!data?.user) throw new Error('未获取到登录用户');

      await completeLogin(data.user);
      setMessage('登录成功！正在跳转…');
      setMessageType('success');
      setTimeout(() => router.replace('/'), 1000);
    } catch (error) {
      const code = (error as { code?: string; error_code?: string })?.code ||
        (error as { error_code?: string })?.error_code;
      let text = error instanceof Error ? error.message : '通行密钥登录失败';
      if (code === 'passkey_disabled') {
        text = '通行密钥尚未在服务端启用，请先用邮箱密码登录';
      } else if (error instanceof Error && error.name === 'NotAllowedError') {
        text = '已取消验证或验证超时，请重试';
      }
      setMessage(text);
      setMessageType('error');
    } finally {
      setPasskeyLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setMessage('');

    try {
      if (isLogin) {
        const { data, error } = await supabase.auth.signInWithPassword({
          email,
          password
        });

        if (error) throw error;

        if (data.user) {
          await completeLogin(data.user);

          setMessage('登录成功！正在跳转…');
          setMessageType('success');

          // 跳转到首页
          setTimeout(() => {
            router.replace('/');
          }, 1000);
          return;
        }
      } else {
        const { data, error } = await supabase.auth.signUp({
          email,
          password
        });

        if (error) throw error;

        if (data.user) {
          // Supabase 有 trigger trg_on_auth_user_created 会自动创建 profiles 表
          // 不需要手动 insert，手动 insert 会被 RLS 拒绝（anon 无 auth.uid()）
          setMessage('注册成功！请检查您的邮箱进行验证。');
          setMessageType('success');
          setIsLogin(true);
        }
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '操作失败');
      setMessageType('error');
    } finally {
      setLoading(false);
    }
  };

  const getMessageStyle = () => {
    switch (messageType) {
      case 'success':
        return 'bg-green-50 dark:bg-green-950/30 text-green-700 dark:text-green-300 border-green-200 dark:border-green-900';
      case 'error':
        return 'bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900';
      case 'warning':
        return 'bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-900';
      default:
        return 'bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-900';
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 flex items-center justify-center py-8 px-4">
      <div className="w-full max-w-sm">
        <div className="bg-white dark:bg-gray-900 border border-gray-200/80 dark:border-gray-800 rounded-2xl shadow-sm p-8">
          {/* 头部 */}
          <div className="text-center mb-8">
            <h1 className="text-2xl font-bold tracking-tight text-gray-900 dark:text-white mb-2">
              {isLogin ? '欢迎回来' : '创建账户'}
            </h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {isLogin ? '登录你的账户继续创作' : '注册新账户，开始你的创作之旅'}
            </p>
          </div>

          {/* 登录/注册切换 */}
          <div className="flex mb-6 p-1 bg-gray-100 dark:bg-gray-800 rounded-lg">
            <button
              type="button"
              onClick={() => setIsLogin(true)}
              className={`flex-1 py-2 px-4 rounded-md text-sm font-medium transition-colors ${
                isLogin
                  ? 'bg-white dark:bg-gray-700 text-gray-900 dark:text-white shadow-sm'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
              }`}
            >
              登录
            </button>
            <button
              type="button"
              onClick={() => setIsLogin(false)}
              className={`flex-1 py-2 px-4 rounded-md text-sm font-medium transition-colors ${
                !isLogin
                  ? 'bg-white dark:bg-gray-700 text-gray-900 dark:text-white shadow-sm'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
              }`}
            >
              注册
            </button>
          </div>

          {/* 消息显示 */}
          {message && (
            <div className={`mb-6 p-3.5 rounded-xl border text-sm ${getMessageStyle()}`} role="alert">
              {message}
            </div>
          )}

          {/* 表单 */}
          <form onSubmit={handleSubmit} className="space-y-5">
            {/* 邮箱输入 */}
            <div>
              <label htmlFor="email" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                邮箱地址
              </label>
              <input
                id="email"
                type="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="w-full px-3.5 py-2.5 border border-gray-200 dark:border-gray-700 rounded-lg text-base bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent transition-shadow"
                autoComplete="email"
              />
            </div>

            {/* 密码输入 */}
            <div>
              <label htmlFor="password" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                密码
              </label>
              <input
                id="password"
                type="password"
                placeholder={isLogin ? '输入密码' : '至少 8 位，含大小写字母或数字其中 2 种'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="w-full px-3.5 py-2.5 border border-gray-200 dark:border-gray-700 rounded-lg text-base bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent transition-shadow"
                autoComplete={isLogin ? 'current-password' : 'new-password'}
              />
            </div>

            {/* 提交按钮 */}
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-blue-600 hover:bg-blue-700 text-white py-2.5 px-4 rounded-lg text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors active:translate-y-px"
            >
              {loading ? (
                <span className="inline-flex items-center justify-center gap-2">
                  <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                  {isLogin ? '登录中…' : '注册中…'}
                </span>
              ) : isLogin ? (
                '登录'
              ) : (
                '创建账户'
              )}
            </button>
          </form>

          {/* 通行密钥（面容 / 指纹）登录，需设备已录入生物识别并注册过通行密钥 */}
          {isLogin && passkeySupported && (
            <>
              <div className="relative my-6">
                <div className="absolute inset-0 flex items-center" aria-hidden="true">
                  <div className="w-full border-t border-gray-200 dark:border-gray-800" />
                </div>
                <div className="relative flex justify-center text-xs">
                  <span className="px-3 bg-white dark:bg-gray-900 text-gray-400 dark:text-gray-500">
                    或使用通行密钥
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={handlePasskeyLogin}
                disabled={passkeyLoading || loading}
                className="w-full flex items-center justify-center gap-2 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700/70 text-gray-800 dark:text-gray-100 py-2.5 px-4 rounded-lg text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors active:translate-y-px"
              >
                {passkeyLoading ? (
                  <span className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
                ) : (
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 11a3 3 0 0 1 3 3c0 2.5-.5 4.5-1.2 6" />
                    <path d="M8.5 14a3.5 3.5 0 0 1 7 0" />
                    <path d="M5.5 14a6.5 6.5 0 0 1 13 0" />
                    <path d="M2.5 14a9.5 9.5 0 0 1 19 0" />
                    <path d="M12 20v2" />
                  </svg>
                )}
                {passkeyLoading ? '等待设备验证…' : '使用面容 / 指纹登录'}
              </button>
              <p className="mt-2 text-center text-xs text-gray-400 dark:text-gray-500">
                需先在个人中心绑定通行密钥
              </p>
            </>
          )}

          {/* 其他选项 */}
          <div className="mt-6 text-center text-sm text-gray-500 dark:text-gray-400">
            {isLogin ? '还没有账户？' : '已有账户？'}
            <button
              type="button"
              onClick={() => setIsLogin(!isLogin)}
              className="ml-1 text-blue-600 dark:text-blue-400 hover:underline font-medium"
            >
              {isLogin ? '立即注册' : '去登录'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
