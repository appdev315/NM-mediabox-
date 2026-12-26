import { Hono } from 'hono';
import type { AppEnv, AnalyticsEvent } from '../types';
import { safeWaitUntil, verifyAdminAuth, normString, edgeCacheKey } from '../utils/helpers';

export const analyticsRouter = new Hono<AppEnv>();

// Жёсткое ограничение длины полей аналитики для защиты от write-амплификации D1
const clampStr = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.slice(0, max);
  return s.length > 0 ? s : null;
};

const COUNTRY_NAMES: Record<string, string> = {
  RU: '🇷🇺 Россия',
  KZ: '🇰🇿 Казахстан',
  BY: '🇧🇾 Беларусь',
  UA: '🇺🇦 Украина',
  UZ: '🇺🇿 Узбекистан',
  ID: '🇮🇩 Индонезия',
  DE: '🇩🇪 Германия',
  US: '🇺🇸 США',
  TR: '🇹🇷 Турция',
  TH: '🇹🇭 Таиланд',
  VN: '🇻🇳 Вьетнам',
  GE: '🇬🇪 Грузия',
  AM: '🇦🇲 Армения',
  AZ: '🇦🇿 Азербайджан',
  KG: '🇰🇬 Кыргызстан',
  TJ: '🇹🇯 Таджикистан',
  MD: '🇲🇩 Молдова',
  IL: '🇮🇱 Израиль',
  PL: '🇵🇱 Польша',
  FR: '🇫🇷 Франция',
  GB: '🇬🇧 Великобритания',
  ES: '🇪🇸 Испания',
  IT: '🇮🇹 Италия',
  NL: '🇳🇱 Нидерланды',
  AE: '🇦🇪 ОАЭ',
  CY: '🇨🇾 Кипр',
  RS: '🇷🇸 Сербия',
  ME: '🇲🇪 Черногория',
  BG: '🇧🇬 Болгария',
  FI: '🇫🇮 Финляндия',
  SE: '🇸🇪 Швеция',
  LV: '🇱🇻 Латвия',
  LT: '🇱🇹 Литва',
  EE: '🇪🇪 Эстония',
};

function formatCountry(code?: string): string {
  if (!code || code === 'XX' || code === 'T1') return '🌐 Не определена';
  const upper = code.toUpperCase();
  if (COUNTRY_NAMES[upper]) return COUNTRY_NAMES[upper];
  if (upper.length === 2 && /^[A-Z]{2}$/.test(upper)) {
    const flag = String.fromCodePoint(...upper.split('').map(c => 127397 + c.charCodeAt(0)));
    return `${flag} ${upper}`;
  }
  return upper;
}

// Anti-spam in-memory rate limiter на IP+session (не более 10 запросов/мин на ключ)
interface TrackRateLimitEntry {
  count: number;
  resetAt: number;
}
const trackLimiter = ((globalThis as any).__analyticsTrackLimiter as Map<string, TrackRateLimitEntry>) ||
  (((globalThis as any).__analyticsTrackLimiter = new Map<string, TrackRateLimitEntry>()));

const TRACK_LIMIT_WINDOW_MS = 60_000;
const TRACK_MAX_REQUESTS_PER_WINDOW = 10;

// Трекинг пользовательских событий (до 100 событий в пакете)
const handleTrack = async (c: any) => {
  if (!c.env.DB) {
    return c.json({ error: 'Database not available' }, 500);
  }
  const body = await c.req.json().catch(() => ({}));
  const rawEvents: AnalyticsEvent[] = Array.isArray(body?.events) ? body.events : body?.events ? [body.events] : [];
  const events = rawEvents.slice(0, 100);
  if (events.length === 0) {
    return c.json({ ok: true, count: 0 });
  }

  // Anti-spam rate limiting: не более 10 запросов в минуту на IP + sessionId
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown';
  const sessionId = clampStr(body.session_id || c.get('sessionId') || '', 100) || '';
  const rateLimitKey = `${ip}:${sessionId}`;
  const now = Date.now();
  const entry = trackLimiter.get(rateLimitKey);
  if (entry && now < entry.resetAt) {
    if (entry.count >= TRACK_MAX_REQUESTS_PER_WINDOW) {
      return c.json({ error: 'Too many requests' }, 429);
    }
    entry.count++;
  } else {
    trackLimiter.set(rateLimitKey, { count: 1, resetAt: now + TRACK_LIMIT_WINDOW_MS });
    if (trackLimiter.size > 10_000) {
      for (const [k, v] of trackLimiter) {
        if (now >= v.resetAt) trackLimiter.delete(k);
      }
    }
  }

  const country = clampStr(c.get('country'), 8);
  const tgUser = c.get('tgUser');
  // Валидация целочисленного user_id для защиты от записи NaN в базу SQLite D1
  const parsedUserId = body.user_id != null ? Number(body.user_id) : undefined;
  const bodyUserId = Number.isSafeInteger(parsedUserId) ? parsedUserId : undefined;

  try {
    const stmt = c.env.DB.prepare(
      `INSERT INTO analytics_events (event_type, country, user_id, session_id, item_type, item_title, item_id, meta, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    );
    const batch = events.map((e: AnalyticsEvent) =>
      stmt.bind(
        clampStr(e.event_type, 40) || 'unknown',
        e.country ? clampStr(e.country, 8) : country,
        // Per-event user_id валидируем так же, как top-level: сырое значение
        // в bind() позволяло записать NaN/мусор и роняло весь батч в 500.
        (e.user_id != null && Number.isSafeInteger(Number(e.user_id)) ? Number(e.user_id) : undefined) ?? bodyUserId ?? tgUser?.id ?? null,
        e.session_id ? clampStr(e.session_id, 100) : sessionId,
        clampStr(e.item_type, 20),
        clampStr(e.item_title, 300),
        clampStr(e.item_id, 120),
        clampStr(typeof e.meta === 'string' ? e.meta : e.meta ? JSON.stringify(e.meta) : '', 2000)
      )
    );
    await c.env.DB.batch(batch);
    return c.json({ ok: true, count: batch.length });
  } catch (e) {
    console.error('D1 error on analytics track:', e);
    return c.json({ ok: false, count: 0 }, 500);
  }
};

analyticsRouter.post('/track', handleTrack);
analyticsRouter.post('/analytics/track', handleTrack);

// Агрегированная статистика для мониторинга (требует ADMIN_API_KEY)
const handleStats = async (c: any) => {
  if (!verifyAdminAuth(c)) {
    return c.json({ error: 'Unauthorized: valid Bearer ADMIN_API_KEY required' }, 401);
  }
  if (!c.env.DB) {
    return c.json({ error: 'Database not available' }, 500);
  }

  const rawSince = Number(c.req.query('windowHours')) || 3;
  const since = Math.min(Math.max(1, Math.floor(rawSince)), 168);

  try {
    const activeUsers = await c.env.DB.prepare(
      `SELECT COUNT(DISTINCT user_id) as users, COUNT(DISTINCT session_id) as sessions, COUNT(*) as events
       FROM analytics_events WHERE ts >= datetime('now', ?)`
    ).bind(`-${since} hours`).first() as { users?: number; sessions?: number; events?: number } | null;

    const newUsers = await c.env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM users WHERE created_at >= datetime('now', ?)`
    ).bind(`-${since} hours`).first() as { cnt?: number } | null;

    const byCountry = await c.env.DB.prepare(
      `SELECT country, COUNT(DISTINCT session_id) as users FROM analytics_events
       WHERE event_type = 'visit' AND ts >= datetime('now', ?)
       GROUP BY country ORDER BY users DESC LIMIT 8`
    ).bind(`-${since} hours`).all();

    const topContent = await c.env.DB.prepare(
      `SELECT item_title, item_type, COUNT(*) as opens FROM analytics_events
       WHERE event_type = 'open' AND item_title IS NOT NULL AND item_title != '' AND ts >= datetime('now', ?)
       GROUP BY item_title, item_type ORDER BY opens DESC LIMIT 8`
    ).bind(`-${since} hours`).all();

    const byType = await c.env.DB.prepare(
      `SELECT item_type, COUNT(*) as cnt FROM analytics_events
       WHERE event_type = 'open' AND ts >= datetime('now', ?)
       GROUP BY item_type ORDER BY cnt DESC`
    ).bind(`-${since} hours`).all();

    // Топ-5 тайтлов отдельно по каждой категории: общий топ забивался
    // adult_catalog-листаниями, и фильмы/сериалы в него не попадали.
    // Категории вне списка (adult_catalog и пр.) отчёт показывает только количеством из byType.
    const TOP_TYPES = ['movie', 'series', 'adult', 'music'];
    const topContentByType: Record<string, any[]> = {};
    for (const tp of TOP_TYPES) {
      const res = await c.env.DB.prepare(
        `SELECT item_title, COUNT(*) as opens FROM analytics_events
         WHERE event_type = 'open' AND item_type = ? AND item_title IS NOT NULL AND item_title != '' AND ts >= datetime('now', ?)
         GROUP BY item_title ORDER BY opens DESC LIMIT 5`
      ).bind(tp, `-${since} hours`).all();
      topContentByType[tp] = (res.results || []).map((r: any) => ({ title: r.item_title, opens: r.opens }));
    }

    const donorRow = await c.env.DB.prepare(
      `SELECT 
         COUNT(*) as total,
         SUM(CASE WHEN meta = 'liftw_ok' THEN 1 ELSE 0 END) as ok,
         SUM(CASE WHEN meta = 'liftw_fail' THEN 1 ELSE 0 END) as fail
       FROM analytics_events 
       WHERE event_type = 'donor_hit' AND ts >= datetime('now', ?)`
    ).bind(`-${since} hours`).first() as { total?: number; ok?: number; fail?: number } | null;

    const donorTotal = donorRow?.total || 0;
    const donorOk = donorRow?.ok || 0;
    const donorFail = donorRow?.fail || 0;
    const donorRate: number | null = donorTotal > 0 ? Number(((donorOk / donorTotal) * 100).toFixed(1)) : null;

    const playbackErrTotalRow = await c.env.DB.prepare(
      `SELECT COUNT(*) as total FROM analytics_events
       WHERE event_type = 'error' AND item_type IN ('movie', 'tv') AND ts >= datetime('now', ?)`
    ).bind(`-${since} hours`).first() as { total?: number } | null;

    const playbackErrTop = await c.env.DB.prepare(
      `SELECT item_title, item_type, meta, COUNT(*) as cnt FROM analytics_events
       WHERE event_type = 'error' AND item_type IN ('movie', 'tv') AND ts >= datetime('now', ?)
       GROUP BY item_title, item_type, meta ORDER BY cnt DESC LIMIT 5`
    ).bind(`-${since} hours`).all();

    const radioErrTotalRow = await c.env.DB.prepare(
      `SELECT COUNT(*) as total FROM analytics_events
       WHERE event_type = 'error' AND item_type = 'radio' AND ts >= datetime('now', ?)`
    ).bind(`-${since} hours`).first() as { total?: number } | null;

    const radioErrTop = await c.env.DB.prepare(
      `SELECT item_title, meta, COUNT(*) as cnt FROM analytics_events
       WHERE event_type = 'error' AND item_type = 'radio' AND ts >= datetime('now', ?)
       GROUP BY item_title, meta ORDER BY cnt DESC LIMIT 5`
    ).bind(`-${since} hours`).all();

    const musicErrTotalRow = await c.env.DB.prepare(
      `SELECT COUNT(*) as total FROM analytics_events
       WHERE event_type = 'error' AND item_type = 'music' AND ts >= datetime('now', ?)`
    ).bind(`-${since} hours`).first() as { total?: number } | null;

    const musicErrTop = await c.env.DB.prepare(
      `SELECT item_title, meta, COUNT(*) as cnt FROM analytics_events
       WHERE event_type = 'error' AND item_type = 'music' AND ts >= datetime('now', ?)
       GROUP BY item_title, meta ORDER BY cnt DESC LIMIT 5`
    ).bind(`-${since} hours`).all();



    return c.json({
      windowHours: since,
      active: {
        users: activeUsers?.users || 0,
        sessions: activeUsers?.sessions || 0,
        events: activeUsers?.events || 0
      },
      newUsers: newUsers?.cnt || 0,
      donorStats: {
        liftw: {
          requests: donorTotal,
          success: donorOk,
          fails: donorFail,
          rate: donorRate
        }
      },
      playbackErrors: {
        total: playbackErrTotalRow?.total || 0,
        top: (playbackErrTop.results || []).map((r: any) => ({ title: r.item_title, type: r.item_type, reason: r.meta, count: r.cnt }))
      },
      radioErrors: {
        total: radioErrTotalRow?.total || 0,
        top: (radioErrTop.results || []).map((r: any) => ({ title: r.item_title, reason: r.meta, count: r.cnt }))
      },
      musicErrors: {
        total: musicErrTotalRow?.total || 0,
        top: (musicErrTop.results || []).map((r: any) => ({ title: r.item_title, reason: r.meta, count: r.cnt }))
      },
      byCountry: (byCountry.results || []).map((r: any) => ({
        country: r.country,
        countryName: formatCountry(r.country),
        users: r.users
      })),
      topContent: (topContent.results || []).map((r: any) => ({ title: r.item_title, type: r.item_type, opens: r.opens })),
      topContentByType,
      byType: (byType.results || []).map((r: any) => ({ type: r.item_type, count: r.cnt }))
    });
  } catch (e) {
    console.error('D1 error on analytics stats:', e);
    return c.json({ error: 'Failed to get analytics stats' }, 500);
  }
};

analyticsRouter.get('/stats', handleStats);
analyticsRouter.get('/analytics/stats', handleStats);

// Диагностика инцидентов парсинга (требует ADMIN_API_KEY)
analyticsRouter.get('/admin/incidents', async (c) => {
  if (!verifyAdminAuth(c)) {
    return c.json({ error: 'Unauthorized: valid Bearer ADMIN_API_KEY required' }, 401);
  }
  if (!c.env.DB) {
    return c.json({ error: 'Database not available' }, 500);
  }

  const rawSince = Number(c.req.query('windowHours')) || 3;
  const since = Math.min(Math.max(1, Math.floor(rawSince)), 168);

  try {
    const totalRow = (await c.env.DB.prepare(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN status = 'auto_fixed' THEN 1 ELSE 0 END) as auto_fixed,
              SUM(CASE WHEN status = 'unresolved' THEN 1 ELSE 0 END) as unresolved,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending
       FROM parsing_incidents WHERE ts >= datetime('now', ?)`
    ).bind(`-${since} hours`).first()) as { total?: number; auto_fixed?: number; unresolved?: number; pending?: number } | null;

    const total = totalRow?.total || 0;
    const autoFixed = totalRow?.auto_fixed || 0;
    const unresolved = totalRow?.unresolved || 0;
    const pending = totalRow?.pending || 0;
    const fixRate: number | null = total > 0 ? Number(((autoFixed / total) * 100).toFixed(1)) : null;

    const topUnresolved = (await c.env.DB.prepare(
      `SELECT title, content_type, fail_type, heal_note, COUNT(*) as cnt
       FROM parsing_incidents
       WHERE ts >= datetime('now', ?) AND status = 'unresolved'
       GROUP BY title, content_type, fail_type
       ORDER BY cnt DESC LIMIT 5`
    ).bind(`-${since} hours`).all()) as { results?: { title: string; content_type: string; fail_type: string; heal_note: string; cnt: number }[] };

    return c.json({
      windowHours: since,
      total,
      autoFixed,
      unresolved,
      pending,
      fixRate,
      topUnresolved: topUnresolved.results || []
    }, 200, {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
  } catch (err: any) {
    console.error('[Sysadmin] Failed to fetch incidents stats:', err);
    return c.json({ error: 'Failed to fetch incidents stats' }, 500);
  }
});

// Инвалидация Edge Cache и синхронизация кэша микросервиса HuggingFace
analyticsRouter.post('/cache/purge', async (c) => {
  if (!verifyAdminAuth(c)) {
    return c.json({ error: 'Unauthorized: valid Bearer ADMIN_API_KEY required' }, 401);
  }

  let body: any = {};
  try {
    body = await c.req.json();
  } catch (_) {}

  const tmdb = String(body.tmdb || c.req.query('tmdb') || '');
  const type = String(body.type || c.req.query('type') || 'movie');
  const title = String(body.title || c.req.query('title') || '');
  const year = String(body.year || c.req.query('year') || '');
  const rawLiftwId = String(body.liftw_id || body.liftwId || c.req.query('liftw_id') || c.req.query('liftwId') || '');
  const liftwId = rawLiftwId ? rawLiftwId.replace(/^liftw_/, '') : '';

  if (!tmdb && !title && !liftwId) {
    return c.json({ error: 'tmdb, title or liftw_id is required for cache purge' }, 400);
  }

  const canonicalType = (type === 'tv' || type === 'series') ? 'tv' : 'movie';
  const edgeCache = (caches as any).default;
  const parsedUrl = new URL(c.req.url);

  const purgedUrls: string[] = [];
  const origins = Array.from(new Set([parsedUrl.origin, 'https://media-box.xyz', 'https://www.media-box.xyz']));

  for (const orig of origins) {
    if (liftwId) {
      const liftwUrl = `${orig}/api/liftw?liftw_id=${encodeURIComponent(liftwId)}`;
      try {
        // Удаляем версионированный ключ edge-кэша (&cv=cv8) и базовый URL
        await edgeCache.delete(edgeCacheKey(c, liftwUrl));
        await edgeCache.delete(new Request(liftwUrl, { method: 'GET' }));
        if (!purgedUrls.includes(liftwUrl)) purgedUrls.push(liftwUrl);
      } catch (_) {}
    }
    if (tmdb) {
      const canonicalUrl = `${orig}/api/liftw?tmdb=${encodeURIComponent(tmdb)}&type=${canonicalType}`;
      try {
        await edgeCache.delete(edgeCacheKey(c, canonicalUrl));
        await edgeCache.delete(new Request(canonicalUrl, { method: 'GET' }));
        if (!purgedUrls.includes(canonicalUrl)) purgedUrls.push(canonicalUrl);
      } catch (_) {}
    }
    if (title) {
      const titleUrl = `${orig}/api/liftw?title=${encodeURIComponent(normString(title))}&year=${encodeURIComponent(year)}&type=${canonicalType}`;
      try {
        await edgeCache.delete(edgeCacheKey(c, titleUrl));
        await edgeCache.delete(new Request(titleUrl, { method: 'GET' }));
        if (!purgedUrls.includes(titleUrl)) purgedUrls.push(titleUrl);
      } catch (_) {}
    }
  }


  const hfBase = c.env.HF_BACKEND_URL || 'https://evro90-nm6.hf.space';
  const hfParams = new URLSearchParams({
    tmdb: tmdb || '',
    type: canonicalType,
    title: title || '',
    year: year || '',
    bypass_cache: 'true'
  });
  safeWaitUntil(c, (async () => {
    try {
      await fetch(`${hfBase}/liftw?${hfParams.toString()}`, {
        signal: AbortSignal.timeout(4000)
      });
    } catch (_) {}
  })());

  return c.json({
    success: true,
    purgedUrls,
    message: 'Edge cache invalidated and HF microservice sync triggered'
  }, 200, {
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  });
});

// Выделенный роут очистки устаревших данных D1 (требует ADMIN_API_KEY)
analyticsRouter.post('/admin/retention', async (c) => {
  if (!verifyAdminAuth(c)) {
    return c.json({ error: 'Unauthorized: valid Bearer ADMIN_API_KEY required' }, 401);
  }
  if (!c.env.DB) {
    return c.json({ error: 'Database not available' }, 500);
  }
  try {
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM analytics_events WHERE ts < datetime('now', '-30 days')"),
      c.env.DB.prepare("DELETE FROM parsing_incidents WHERE ts < datetime('now', '-30 days')")
    ]);
    return c.json({ ok: true, message: 'Retention purge completed' });
  } catch (e) {
    console.error('D1 error on retention purge:', e);
    return c.json({ error: 'Failed to execute retention purge' }, 500);
  }
});
