'use client';

import React, { createContext, useContext, useEffect, useState, ReactNode, useCallback } from 'react';
import { supabase } from './supabase-config';
import { initUserTasks, clearUserTasksCache } from './task';

// 登录链路节流：3 秒内同一 user_id 只执行一次 initializeUserTasks，
// 避免 onAuthStateChange(SIGNED_IN) 与登录页 completeLogin 重复触发 initUserTasks + refreshProfile
const INIT_USER_TASKS_THROTTLE_MS = 3000;
const lastInitUserTasksAt = new Map<string, number>();

export interface UserProfile {
  user_id?: string;
  username?: string;
  avatar_url?: string;
  email: string;
  level?: number;
  coins?: number;
  experience?: number;
  consecutive_logins?: number;
  last_login?: string;
}

interface AuthContextType {
  userProfile: UserProfile | null;
  loading: boolean;
  refreshProfile: () => Promise<void>;
  applyProfileSnapshot: (patch: Partial<UserProfile> & { user_id: string }) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

interface AuthProviderProps {
  children: ReactNode;
}

export const AuthProvider: React.FC<AuthProviderProps> = ({ children }) => {
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);

  // forceServer=true 时跳过 localStorage 快速路径，强制从 Supabase 拉取最新资产
  // （领奖 / 登录签到后调用 refreshProfile 需要立即反映金币、经验、等级变化）
  const loadUserProfile = useCallback(async (forceServer = false) => {
    try {
      // Check if we're in a browser environment
      if (typeof window === 'undefined') {
        setLoading(false);
        return;
      }

      // 先检查localStorage
      if (!forceServer) {
        const profileData = localStorage.getItem('userProfile');
        if (profileData) {
          try {
            const profile = JSON.parse(profileData);
            setUserProfile(profile);
            setLoading(false);
            return;
          } catch (parseError) {
            console.error('Error parsing localStorage profile:', parseError);
            localStorage.removeItem('userProfile');
          }
        }
      }

      // 从Supabase获取session
      const {
        data: { session }
      } = await supabase.auth.getSession();
      if (session?.user) {
        const { data: profile, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('user_id', session.user.id)
          .maybeSingle();

        if (profile) {
          localStorage.setItem('userProfile', JSON.stringify(profile));
          setUserProfile(profile);
        } else if (!error) {
          // profiles 表里没有该用户的记录（如 Supabase 恢复后数据丢失）
          // 从 auth session 构造一个最小 profile 并写入 DB
          const fallbackProfile = {
            user_id: session.user.id,
            email: session.user.email || '',
            username: (session.user.email || 'user').split('@')[0],
            level: 1,
            coins: 0,
            experience: 0,
            consecutive_logins: 1,
            last_login: new Date().toISOString()
          };
          const { data: inserted } = await supabase
            .from('profiles')
            .upsert(fallbackProfile, { onConflict: 'user_id' })
            .select()
            .maybeSingle();

          const finalProfile = inserted || fallbackProfile;
          localStorage.setItem('userProfile', JSON.stringify(finalProfile));
          setUserProfile(finalProfile as UserProfile);
        } else {
          setUserProfile(null);
        }
      } else {
        setUserProfile(null);
      }
    } catch (error) {
      console.error('Error loading user profile:', error);
      setUserProfile(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshProfile = useCallback(async () => {
    await loadUserProfile(true);
  }, [loadUserProfile]);

  // 用 RPC 返回的资产快照即时更新全局 profile 与 localStorage，不发起任何网络请求
  const applyProfileSnapshot = useCallback((patch: Partial<UserProfile> & { user_id: string }): void => {
    setUserProfile(prev => {
      const merged: UserProfile = { email: '', ...(prev ?? {}), ...patch };
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem('userProfile', JSON.stringify(merged));
        } catch (error) {
          console.error('保存用户资料快照失败:', error);
        }
      }
      return merged;
    });
  }, []);

  const logout = async () => {
    try {
      await supabase.auth.signOut();
      if (typeof window !== 'undefined') {
        localStorage.removeItem('userProfile');
        localStorage.removeItem('userSession');
      }
      clearUserTasksCache();
      lastInitUserTasksAt.clear();
      setUserProfile(null);
    } catch (error) {
      console.error('Logout error:', error);
    }
  };

  const initializeUserTasks = useCallback(async (userId: string) => {
    const now = Date.now();
    const lastAt = lastInitUserTasksAt.get(userId) ?? 0;
    if (now - lastAt < INIT_USER_TASKS_THROTTLE_MS) return;
    lastInitUserTasksAt.set(userId, now);
    try {
      // 幂等初始化：已初始化则只做每日/每周重置检查，不阻塞登录流程
      // 登录进度上报统一在登录页完成（带"当天首次"判断），此处不再上报，避免同一次登录重复计数
      await initUserTasks(userId);
      // 刷新用户资料以反映最新状态
      await refreshProfile();
    } catch (error) {
      console.error('初始化用户任务失败:', error);
    }
  }, [refreshProfile]);

  const handleUserLogin = useCallback(async (profile: UserProfile) => {
    try {
      if (profile.user_id) {
        // 将任务初始化设为异步非阻塞操作
        // 这样用户可以立即看到登录成功，任务初始化在后台进行
        initializeUserTasks(profile.user_id).catch(error => {
          console.error('后台任务初始化失败:', error);
        });
      }
    } catch (error) {
      console.error('处理用户登录失败:', error);
    }
  }, [initializeUserTasks]);

  useEffect(() => {
    let isMounted = true;

    const loadProfile = async () => {
      await loadUserProfile();
    };

    if (isMounted) {
      loadProfile();
    }

    // 监听认证状态变化
    // 注意：supabase-js 发出这些事件时正持有内部锁，并会等待回调返回。回调里不能直接 await
    // 数据库查询——查询本身也要等同一把锁，双方互等就是死锁。标签页从后台切回前台时库会
    // 重新读取会话并再次发出 SIGNED_IN，必然触发；此后本页面的所有数据库请求都发不出去
    // （表现为文章一直"加载中"、首页列表为空）。因此回调必须同步返回，工作推到下一个事件循环。
    const {
      data: { subscription }
    } = supabase.auth.onAuthStateChange((event, session) => {
      setTimeout(() => {
        void (async () => {
          if (!isMounted) return;

          if (event === 'SIGNED_IN' && session?.user) {
            const { data: profile, error } = await supabase
              .from('profiles')
              .select('*')
              .eq('user_id', session.user.id)
              .maybeSingle();

            if (profile && isMounted) {
              localStorage.setItem('userProfile', JSON.stringify(profile));
              setUserProfile(profile);

              // 处理用户登录
              await handleUserLogin(profile);
            } else if (!error && isMounted) {
              // profiles 表无记录（Supabase 恢复后数据丢失场景），自动补建
              const fallbackProfile = {
                user_id: session.user.id,
                email: session.user.email || '',
                username: (session.user.email || 'user').split('@')[0],
                level: 1,
                coins: 0,
                experience: 0,
                consecutive_logins: 1,
                last_login: new Date().toISOString()
              };
              const { data: inserted } = await supabase
                .from('profiles')
                .upsert(fallbackProfile, { onConflict: 'user_id' })
                .select()
                .maybeSingle();

              const finalProfile = inserted || fallbackProfile;
              localStorage.setItem('userProfile', JSON.stringify(finalProfile));
              setUserProfile(finalProfile as UserProfile);
            }
          } else if (event === 'SIGNED_OUT' && isMounted) {
            localStorage.removeItem('userProfile');
            localStorage.removeItem('userSession');
            clearUserTasksCache();
            lastInitUserTasksAt.clear();
            setUserProfile(null);
          }
        })();
      }, 0);
    });

    return () => {
      isMounted = false;
      subscription.unsubscribe();
    };
  }, [loadUserProfile, handleUserLogin]);

  const value: AuthContextType = {
    userProfile,
    loading,
    refreshProfile,
    applyProfileSnapshot,
    logout
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
