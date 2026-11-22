import { CF_API_BASE } from '../hooks/useApi';
import { clientCache } from './clientCache';
import { fetchWithRetry } from './fetchWithRetry';
import { getAvailability, setAvailability } from './availability';
import { buildLiftwQuery } from './mediaUtils';

// Map of active in-flight stream promises shared across card clicks and Movie.tsx
export const inFlightStreamMap = new Map<string, Promise<any>>();

export interface StreamItemMeta {
  title?: string;
  name?: string;
  year?: string | number;
  type?: string;
  original_title?: string;
  original_name?: string;
  title_ru?: string;
  liftw_id?: string | number;
  release_date?: string;
  isUpcoming?: boolean;
}

// AbortSignal.timeout недоступен на iOS Safari < 16 / старых WebView —
// без фолбэка CF-предпрогрев молча отключался на этих устройствах.
function timeoutSignal(ms: number): AbortSignal {
  const anyAbortSignal = AbortSignal as any;
  if (typeof anyAbortSignal?.timeout === 'function') {
    return anyAbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/**
 * Pre-warms video stream upon card click or component mount.
 * Non-blocking, saves result directly to clientCache.
 */
export function prewarmStream(
  id: string | number,
  item: StreamItemMeta,
  language = 'ru-RU'
): Promise<any> {
  if (!id) return Promise.resolve(null);

  const strId = String(id);
  if (
    item.type === 'adult' || 
    (item as any).isAdult || 
    strId.startsWith('ep_') || 
    strId.startsWith('rt_')
  ) {
    return Promise.resolve(null);
  }

  const rawType = item.type || 'movie';
  const resolvedType = (rawType === 'series' || rawType === 'tv') ? 'tv' : 'movie';
  const streamCacheKey = `liftw_stream_v4_${id}_${resolvedType}`;

  // 1. Instant check in clientCache
  const cached = clientCache.get<any>(streamCacheKey);
  if (cached && cached.iframe) {
    return Promise.resolve(cached);
  }

  // 1b. Fresh negative signal (missing ≤2h): skip network, no extra load
  if (getAvailability(resolvedType, id) === 'missing') {
    return Promise.resolve(null);
  }

  // 1c. Block if movie is unreleased (saves backend bandwidth and error logs)
  if (item.isUpcoming) {
    return Promise.resolve(null);
  }
  if (resolvedType !== 'tv' && item.release_date) {
    const relTime = new Date(item.release_date).getTime();
    if (!isNaN(relTime) && relTime > Date.now()) {
      return Promise.resolve(null);
    }
  }

  // 2. Reuse active in-flight request if already kicked off
  if (inFlightStreamMap.has(streamCacheKey)) {
    return inFlightStreamMap.get(streamCacheKey)!;
  }

  const title = item.title || item.name || '';
  if (!title) return Promise.resolve(null);

  const bgQuery = buildLiftwQuery({
    title,
    year: item.year || (item.release_date ? String(item.release_date).slice(0, 4) : ''),
    type: resolvedType,
    tmdb: id,
    title_ru: item.title_ru,
    original_title: item.original_title,
    original_name: item.original_name,
    liftw_id: item.liftw_id,
    language,
  });

  const promise = (async () => {
    try {
      // 0. Проверяем асинхронный IndexedDB-кэш устройства перед походом в сеть
      const asyncCached = await clientCache.getAsync<any>(streamCacheKey);
      if (asyncCached && asyncCached.iframe) {
        return asyncCached;
      }

      // 1. Query Cloudflare Edge (primary edge, 0 redundant backend hits)
      let data: any = null;
      try {
        const cfRes = await fetchWithRetry(`${CF_API_BASE}/liftw?${bgQuery}`, {
          maxRetries: 1,
          baseDelayMs: 200,
          maxDelayMs: 600,
          signal: timeoutSignal(5000),
        });
        if (cfRes.ok) {
          const cfJson = await cfRes.json();
          if (cfJson && cfJson.iframe) {
            data = cfJson;
          }
        }
      } catch (_) {}

      if (data && data.iframe) {
        // TV: 30m TTL so ongoing episode lists stay fresh; Movies: 90 days (static descriptors)
        const ttlSeconds = resolvedType === 'tv' ? 1800 : 7776000;
        clientCache.set(streamCacheKey, data, ttlSeconds);
        setAvailability(resolvedType, id, 'available');
      }
      return data;
    } catch (_) {
      return null;
    } finally {
      inFlightStreamMap.delete(streamCacheKey);
    }
  })();

  inFlightStreamMap.set(streamCacheKey, promise);
  return promise;
}
