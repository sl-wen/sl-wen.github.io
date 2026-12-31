import { supabase } from './supabase-config';
import { withCache, getCacheKey } from './cache';

export const getVisitCount = async (): Promise<number> => {
  const cacheKey = getCacheKey('stats', 'visits');

  return withCache(cacheKey, async () => {
    const { data, error } = await supabase.from('stats').select('total_views').single();

    if (error) throw error;
    return data?.total_views || 0;
  }, 1 * 60 * 1000); // 1分钟缓存，访问量更新频率较高
};

// 站点访问量 +1：服务端原子 RPC（003 迁移修复触发器豁免后生效）
// 回退：RPC 未部署时用旧读改写（有并发丢失但兼容）
export const incrementVisitCount = async (): Promise<void> => {
  try {
    const { error } = await supabase.rpc('increment_site_views');
    if (!error) return;

    if (error.code === 'PGRST202' || /Could not find the function/i.test(error.message || '')) {
      // RPC 未部署 → 旧读改写路径
      const total_views = await getVisitCount();
      const { error: updError } = await supabase
        .from('stats')
        .update({ total_views: total_views + 1 })
        .eq('status_id', 'views');
      if (updError) throw updError;
      return;
    }
    throw error;
  } catch (error) {
    console.log('更新访问量失败:', error);
  }
};

// 文章浏览 +1：服务端原子 RPC；未部署时回退旧读改写。
// 返回服务端权威计数（并发安全），供 UI 直接显示而非本地 +1
export const recordPostsView = async (post_id: string, currentViews?: number): Promise<number | null> => {
  try {
    const { data, error } = await supabase.rpc('increment_post_views', { p_post_id: post_id });
    if (!error) {
      // RPC 返回自增后的权威值
      return typeof data === 'number' ? data : null;
    }

    if (error.code === 'PGRST202' || /Could not find the function/i.test(error.message || '')) {
      // RPC 未部署 → 旧读改写路径
      let baseViews = currentViews;
      if (baseViews === undefined) {
        const { data } = await supabase
          .from('posts')
          .select('views')
          .eq('post_id', post_id)
          .maybeSingle();
        baseViews = data?.views ?? 0;
      }
      const { error: updError } = await supabase
        .from('posts')
        .update({ views: (baseViews ?? 0) + 1 })
        .eq('post_id', post_id);
      if (updError) throw updError;
      return (baseViews ?? 0) + 1;
    }
    throw error;
  } catch (error) {
    console.log('记录文章访问失败:', error);
    return null;
  }
};
