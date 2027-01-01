'use client';

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/utils/auth-context';
import { supabase } from '@/utils/supabase-config';
import { Button, Card, Alert, Input } from '@/components/ui';

/** 与后端 reset_password_confirm 一致：至少 8 位，含大小写字母或数字其中 2 种。 */
function validatePasswordStrength(password: string): string {
  if (password.length < 8) return '密码至少需要 8 位';
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(password)).length;
  if (kinds < 2) return '密码需包含大小写字母或数字其中 2 种';
  return '';
}

/** 邮件链接落地（?reset_token=...）——免登录的密码重置流程。 */
function ResetPasswordPanel({ token }: { token: string }) {
  const router = useRouter();
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [messageType, setMessageType] = useState<'info' | 'success' | 'warning' | 'error'>('info');
  const [done, setDone] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage('');
    const strengthError = validatePasswordStrength(newPassword);
    if (strengthError) {
      setMessage(strengthError);
      setMessageType('error');
      return;
    }
    if (newPassword !== confirmPassword) {
      setMessage('两次输入的密码不一致');
      setMessageType('error');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/auth/reset_password_confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword })
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string; error_message?: string };
      if (!res.ok) {
        throw new Error(data.message || data.error_message || '重置失败，请重试');
      }
      setDone(true);
      setMessage('密码已重置成功，请使用新密码登录');
      setMessageType('success');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '重置失败，请重试');
      setMessageType('error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 flex items-center justify-center py-8 px-4">
      <div className="w-full max-w-sm">
        <Card size="lg" variant="elevated" className="shadow-lg">
          <div className="text-center mb-8">
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">设置新密码</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {done ? '重置完成' : '请为您的账户设置新密码'}
            </p>
          </div>

          {message && (
            <Alert variant={messageType} className="mb-6">
              {message}
            </Alert>
          )}

          {done ? (
            <Button variant="primary" size="lg" className="w-full" onClick={() => router.push('/login')}>
              前往登录
            </Button>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-5">
              <Input
                label="新密码"
                type="password"
                placeholder="至少 8 位，含大小写字母或数字其中 2 种"
                value={newPassword}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNewPassword(e.target.value)}
                required
                autoComplete="new-password"
              />
              <Input
                label="确认新密码"
                type="password"
                placeholder="再次输入新密码"
                value={confirmPassword}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setConfirmPassword(e.target.value)}
                required
                autoComplete="new-password"
              />
              <Button type="submit" variant="primary" size="lg" className="w-full" disabled={loading}>
                {loading ? '提交中...' : '设置新密码'}
              </Button>
            </form>
          )}
        </Card>
      </div>
    </div>
  );
}

export default function SettingsPage() {
  const { userProfile, logout } = useAuth();
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [messageType, setMessageType] = useState<'info' | 'success' | 'warning' | 'error'>('info');

  // 邮件重置链接落地时用户必然未登录，视为免登录流程，跳过未登录跳转。
  // token 只能在客户端读取（window.location.search），SSR 时为空——
  // 为避免 hydration 不一致（React #418），用 useEffect 在挂载后再切换到重置流程，
  // 首帧服务端与客户端都渲染「需要登录」外壳，随后无闪断地替换为重置面板。
  const [resetToken, setResetToken] = useState('');
  const [resetTokenReady, setResetTokenReady] = useState(false);
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('reset_token') || '';
    setResetToken(token);
    setResetTokenReady(true);
  }, []);
  const isResetFlow = resetTokenReady && resetToken.length > 0;

  // 检查登录状态（reset 流程挂载完成后才判断，避免误跳登录页）
  useEffect(() => {
    if (!resetTokenReady) return;
    if (!isResetFlow && !userProfile) {
      router.push('/login');
    }
  }, [resetTokenReady, isResetFlow, userProfile, router]);

  if (isResetFlow) {
    return <ResetPasswordPanel token={resetToken} />;
  }

  const handleLogout = async () => {
    try {
      await logout();
      router.push('/');
    } catch (error) {
      setMessage('登出失败，请重试');
      setMessageType('error');
    }
  };

  const handleDeleteAccount = async () => {
    if (!confirm('确定要删除账户吗？此操作不可恢复！')) {
      return;
    }

    setLoading(true);
    try {
      const {
        data: { user }
      } = await supabase.auth.getUser();
      if (!user) throw new Error('用户未登录');

      // 删除用户资料
      const { error: profileError } = await supabase
        .from('profiles')
        .delete()
        .eq('user_id', user.id);

      if (profileError) throw profileError;

      // 删除用户账户（需要服务端配合）
      setMessage('账户删除请求已提交，请联系管理员完成删除');
      setMessageType('warning');

      // 登出用户
      await logout();
      router.push('/');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '删除失败');
      setMessageType('error');
    } finally {
      setLoading(false);
    }
  };

  const handleChangePassword = async () => {
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(userProfile?.email || '');
      if (error) throw error;

      setMessage('密码重置邮件已发送，请检查您的邮箱');
      setMessageType('success');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '发送失败');
      setMessageType('error');
    }
  };

  if (!userProfile) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-950">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-50 mb-4">需要登录</h1>
          <p className="text-gray-600 dark:text-gray-400 mb-4">请先登录以访问设置页面</p>
          <Button onClick={() => router.push('/login')}>前往登录</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 py-8">
      <div className="max-w-2xl mx-auto px-4">
        <Card size="lg" variant="elevated" className="shadow-lg">
          {/* 页面标题 */}
          <div className="text-center mb-8">
            <h1 className="text-3xl font-bold text-gray-900 dark:text-white mb-2">账户设置</h1>
            <p className="text-gray-600 dark:text-gray-300">管理您的账户偏好设置</p>
          </div>

          {/* 消息提示 */}
          {message && (
            <Alert variant={messageType} className="mb-6">
              {message}
            </Alert>
          )}

          {/* 设置选项 */}
          <div className="space-y-6">
            {/* 账户管理 */}
            <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl p-6">
              <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-50 mb-4">账户管理</h2>

              <div className="space-y-4">
                {/* 个人资料 */}
                <div className="flex items-center justify-between py-3 border-b border-gray-100 dark:border-gray-800">
                  <div>
                    <h3 className="font-medium text-gray-900 dark:text-gray-50">个人资料</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-300">编辑您的用户名、头像等信息</p>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => router.push('/profile')}>
                    编辑
                  </Button>
                </div>

                {/* 更改密码 */}
                <div className="flex items-center justify-between py-3 border-b border-gray-100 dark:border-gray-800">
                  <div>
                    <h3 className="font-medium text-gray-900 dark:text-gray-50">更改密码</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-300">通过邮箱重置您的密码</p>
                  </div>
                  <Button variant="ghost" size="sm" onClick={handleChangePassword}>
                    重置密码
                  </Button>
                </div>

                {/* 登出 */}
                <div className="flex items-center justify-between py-3 border-b border-gray-100 dark:border-gray-800">
                  <div>
                    <h3 className="font-medium text-gray-900 dark:text-gray-50">退出登录</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-300">安全退出您的账户</p>
                  </div>
                  <Button variant="ghost" size="sm" onClick={handleLogout}>
                    退出登录
                  </Button>
                </div>
              </div>
            </div>

            {/* 外观设置 */}
            <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl p-6">
              <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-50 mb-4">外观设置</h2>

              <div className="space-y-4">
                {/* 主题设置 */}
                <div className="flex items-center justify-between py-3">
                  <div>
                    <h3 className="font-medium text-gray-900 dark:text-gray-50">主题模式</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-300">选择浅色或深色主题</p>
                  </div>
                  <select className="px-3 py-2 border border-gray-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500">
                    <option value="light">浅色</option>
                    <option value="dark">深色</option>
                    <option value="system">跟随系统</option>
                  </select>
                </div>
              </div>
            </div>

            {/* 隐私设置 */}
            <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl p-6">
              <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-50 mb-4">隐私设置</h2>

              <div className="space-y-4">
                {/* 数据导出 */}
                <div className="flex items-center justify-between py-3 border-b border-gray-100 dark:border-gray-800">
                  <div>
                    <h3 className="font-medium text-gray-900 dark:text-gray-50">数据导出</h3>
                    <p className="text-sm text-gray-600 dark:text-gray-300">下载您的所有数据</p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setMessage('数据导出功能开发中...')}
                  >
                    导出数据
                  </Button>
                </div>
              </div>
            </div>

            {/* 危险区域 */}
            <div className="bg-red-50 border border-red-200 rounded-lg p-6">
              <h2 className="text-xl font-semibold text-red-900 mb-4">危险区域</h2>

              <div className="space-y-4">
                {/* 删除账户 */}
                <div className="flex items-center justify-between py-3">
                  <div>
                    <h3 className="font-medium text-red-900">删除账户</h3>
                    <p className="text-sm text-red-600">
                      永久删除您的账户和所有数据，此操作不可恢复
                    </p>
                  </div>
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={handleDeleteAccount}
                    disabled={loading}
                  >
                    {loading ? '删除中...' : '删除账户'}
                  </Button>
                </div>
              </div>
            </div>
          </div>

          {/* 返回按钮 */}
          <div className="mt-8 pt-6 border-t border-gray-200">
            <Button variant="ghost" size="lg" onClick={() => router.back()} className="w-full">
              返回
            </Button>
          </div>
        </Card>
      </div>
    </div>
  );
}
