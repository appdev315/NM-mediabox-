import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useApi, type Genre, CF_API_BASE } from '../hooks/useApi';
import { clientCache } from '../utils/clientCache';
import { prewarmStream } from '../utils/streamPreloader';
import { deduplicateMediaList, isRussianOrigin, isNonRussianLang } from '../utils/mediaUtils';
import { AvailBadge } from '../components/AvailBadge';
import { useLanguage } from '../context/LanguageContext';
import { TrailerFeed } from '../components/TrailerFeed';
import { TrailerStoriesBar } from '../components/TrailerStoriesBar';
import { WebApp } from '../telegram';
import { useHomeState } from '../context/HomeStateContext';
import { useResolvedPoster } from '../hooks/useResolvedPoster';
import { MovieBottomBanner } from '../components/MovieBottomBanner';
import { BannerAd } from '../components/BannerAd';
import { PosterGridSkeleton } from '../components/Skeleton';
import { favoritesManager } from '../utils/favoritesManager';

// «Продолжить просмотр»: чередуем фильмы и сериалы вместо «сначала все фильмы» —
// иначе при ≥12 фильмов в истории сериалы никогда не попадали в лимит секции.
function buildContinueWatching(limit = 12): any[] {
  const pick = (type: 'movie' | 'series') =>
    (favoritesManager.getHistory(type) || [])
      .filter((i: any) => i?.id)
      .map((i: any) => ({ ...i, type: i.type === 'tv' ? 'series' : (i.type || type) }));
  const movies = pick('movie');
  const series = pick('series');
  const merged: any[] = [];
  const seen = new Set<string>();
  let mi = 0;
  let si = 0;
  while (merged.length < limit && (mi < movies.length || si < series.length)) {
    const take = (item: any) => {
      const key = `${item.type}_${item.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(item);
    };
    if (mi < movies.length) take(movies[mi++]);
    if (merged.length < limit && si < series.length) take(series[si++]);
  }
  return merged;
}

interface MovieCardProps {
  item: any;
  mediaType: string;
  comingSoonText: string;
  onNavigate: (id: string | number, mediaType: string, country?: string, meta?: any) => void;
}

const MovieCard = React.memo(function MovieCard({
  item,
  mediaType,
  comingSoonText,
  onNavigate,
}: MovieCardProps) {
  const { t, language } = useLanguage();
  const resolvedPoster = useResolvedPoster(item, language);
  const displayPoster = resolvedPoster || item?.poster;
  const targetMediaType = item?.type || mediaType;

  const itemTitle = (language !== 'ru-RU' && (item.origin_name || item.original_title || item.original_name))
    ? (item.origin_name || item.original_title || item.original_name)
    : (item.title || item.name);

  const posterSrcSet = React.useMemo(() => {
    if (!displayPoster || typeof displayPoster !== 'string') return undefined;
    const match = displayPoster.match(/\/t\/p\/[^\/]+(\/.+)$/);
    if (!match) return undefined;
    const cleanPath = match[1];
    const isProxied = displayPoster.includes('/api/image') || displayPoster.includes('workers.dev');
    const base = isProxied ? `${CF_API_BASE}/image?path=/t/p` : 'https://image.tmdb.org/t/p';

    const isDataSaver = typeof navigator !== 'undefined' && (
      Boolean((navigator as any).connection?.saveData) || 
      ['slow-2g', '2g'].includes((navigator as any).connection?.effectiveType)
    );

    if (isDataSaver) {
      return `${base}/w92${cleanPath} 92w, ${base}/w154${cleanPath} 154w`;
    }

    const isMobile = typeof window !== 'undefined' && (
      window.innerWidth <= 640 || 
      /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
    );

    if (isMobile) {
      return `${base}/w154${cleanPath} 154w, ${base}/w185${cleanPath} 185w`;
    }

    return `${base}/w154${cleanPath} 154w, ${base}/w185${cleanPath} 185w, ${base}/w342${cleanPath} 342w`;
  }, [displayPoster]);

  if (!item || !item.id) return null;

  const isAdultItem = item.isAdult || item.type === 'adult' || String(item.id).startsWith('ep_') || String(item.id).startsWith('rt_');

  return (
    <div 
      onPointerDown={() => {
        if (!isAdultItem) prewarmStream(item.id, item);
      }}
      onClick={(e) => {
        e.stopPropagation();
        (document.activeElement as HTMLElement)?.blur();
        if (!isAdultItem) prewarmStream(item.id, item);
        onNavigate(item.id, targetMediaType, undefined, {
          title: itemTitle,
          year: item.year,
          liftw_id: item.liftw_id
        });
      }}
      className="flex flex-col gap-2 cursor-pointer group relative z-10 card-hover rounded-xl"
    >
      <div className="relative overflow-hidden rounded-xl shadow-sm aspect-[2/3] bg-[var(--hint-color)]">
        {item.isUpcoming && (
          <div className="absolute top-2 left-2 z-20">
            <span className="bg-amber-500 text-black text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md shadow-md flex items-center gap-1 border border-amber-400/40">
              ⏳ {comingSoonText}
            </span>
          </div>
        )}
        {isAdultItem && (
          <div className="absolute top-2 left-2 z-20">
            <span className="bg-red-600 text-white text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md shadow-md flex items-center gap-1 border border-red-500/40">
              {t('adultCategory') || '18+'}
            </span>
          </div>
        )}
        <img 
          src={displayPoster} 
          srcSet={posterSrcSet}
          sizes="(max-width: 640px) 154px, 342px"
          alt={item.title || item.name || 'Poster'} 
          width={300}
          height={450}
          className="w-full h-full object-cover"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={(e) => {
            const currentSrc = e.currentTarget.src;
            if (currentSrc && currentSrc.includes('image.tmdb.org') && !e.currentTarget.dataset.proxied) {
              e.currentTarget.dataset.proxied = 'true';
              const match = currentSrc.match(/\/t\/p\/[^\/]+\/.+$/);
              if (match) {
                e.currentTarget.src = `${CF_API_BASE}/image?path=${match[0]}`;
                return;
              }
            }
            e.currentTarget.onerror = null;
            e.currentTarget.src = isAdultItem
              ? 'https://placehold.co/400x300/242f3d/ffffff?text=18+'
              : 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450"><rect width="300" height="450" fill="%23242f3d"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="%23ffffff" font-size="18" font-family="sans-serif">No Poster</text></svg>';
          }}
        />
        {item.duration && (
          <div className="absolute bottom-1.5 right-1.5 bg-black/80 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-md z-20">
            {item.duration}
          </div>
        )}
        {!isAdultItem && <AvailBadge type={targetMediaType} id={item.id} />}
      </div>
      <div className="mt-1 px-1">
        <h3 className="font-bold text-sm leading-tight line-clamp-1 break-words">{itemTitle}</h3>
        <p className="text-[11px] opacity-70 mt-1 font-medium flex items-center gap-1.5 flex-wrap">
          {item.rating && item.rating > 0 && (
            <span className="flex items-center gap-1">
              <span 
                className="px-1 py-0.5 rounded text-[8px] font-black uppercase tracking-wider leading-none border" 
                style={{ borderColor: 'var(--text-color)', color: 'var(--text-color)' }}
              >
                IMDb
              </span>
              <span className="font-bold">{item.rating.toFixed(1)}</span>
            </span>
          )}
          {item.rating && item.rating > 0 && item.year && <span className="opacity-40">•</span>}
          {item.year && <span>{item.year}</span>}
        </p>
      </div>
    </div>
  );
});

export function Home() {
  const navigate = useNavigate();
  const { fetchMovies, fetchSeries, searchContent, fetchGenres, fetchCategorizedHome, fetchAdditionalCategories, fetchAdultSearch, loading } = useApi();
  const { language, t } = useLanguage();

  const {
    activeTab,
    setActiveTab,
    selectedGenre,
    setSelectedGenre,
    page,
    setPage,
    items,
    setItems,
    homeSections,
    setHomeSections,
    searchQuery,
    setSearchQuery,
    isSearching,
    setIsSearching,
    setIsSearchOpen,
    getScrollY,
    setScrollY
  } = useHomeState();

  const [genres, setGenres] = useState<Genre[]>([]);
  const [sortBy, setSortBy] = useState<'popularity.desc' | 'vote_average.desc'>('popularity.desc');
  const [searchInput, setSearchInput] = useState<string>(searchQuery);
  const [modalTrailerTarget, setModalTrailerTarget] = useState<{ id?: number; index?: number } | null>(null);
  // «Продолжить просмотр»: локальная история уже пишется при просмотре —
  // выводим её рядом на главной вместо дублирующего поиска в Избранном.
  const [continueWatching, setContinueWatching] = useState<any[]>(() => buildContinueWatching());
  // Облачная гидрация (как в Favorites): подтягивает позиции с других устройств
  // и перечитывает локальную историю после записи сериалов.
  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      favoritesManager.hydrateHistoryFromCloud('movie'),
      favoritesManager.hydrateHistoryFromCloud('series'),
    ]).then(() => {
      if (!cancelled) setContinueWatching(buildContinueWatching());
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const [loadingMoreCategories, setLoadingMoreCategories] = useState(false);
  const [hasMoreCategories, setHasMoreCategories] = useState(true);
  const [hasMoreItems, setHasMoreItems] = useState(true);
  const isFirstRender = useRef(true);
  const hasRestoredScrollRef = useRef(false);
  // Защита от гонки состояний: номер поколения запроса для отбрасывания устаревших ответов API
  const loadSeqRef = useRef<number>(0);
  // Live search: debounce timer + abort for stale requests
  const searchDebounceRef = useRef<any>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    document.title = 'MediaBox';
    return () => {
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
      try { searchAbortRef.current?.abort(); } catch (_) {}
    };
  }, []);

  const currentFilterLabel = useMemo(() => {
    if (selectedGenre) {
      if (selectedGenre === 'trending') return t('trending') || 'Popular';
      if (selectedGenre === 'adult') return t('adultCategory') || '18+';
      const gMatch = genres.find(g => String(g.id) === String(selectedGenre));
      if (gMatch) return gMatch.name;
      const sMatch = homeSections.find(s => String(s.genreId) === String(selectedGenre) || String(s.id) === String(selectedGenre));
      if (sMatch) return sMatch.name;
      return t('allGenres');
    }
    if (sortBy === 'vote_average.desc') {
      return '⭐ Top IMDb';
    }
    return '';
  }, [selectedGenre, sortBy, genres, homeSections, language, t]);

  useEffect(() => {
    // Синхронизируем строку ввода только при внешнем сбросе запроса
    if (!searchQuery && searchInput) {
      setSearchInput('');
    }
  }, [searchQuery]);

  useEffect(() => {
    if (activeTab !== 'movie' && activeTab !== 'series') {
      setActiveTab('movie');
    }
  }, [activeTab, setActiveTab]);

  // Synchronous initial restore from client cache for 0ms loading state on tab switch
  useEffect(() => {
    if (searchQuery.trim().length === 0 && !selectedGenre && sortBy === 'popularity.desc' && page === 1 && homeSections.length === 0) {
      const cacheKey = `categorized_home_v9_${activeTab === 'movie' ? 'movie' : 'tv'}_${language}`;
      const cached = clientCache.get(cacheKey) as any[];
      if (Array.isArray(cached) && cached.length > 0) {
        setHomeSections(cached);
      }
    }
  }, [activeTab, language]);

  useEffect(() => {
    WebApp.expand();
    const platform = WebApp.platform || 'unknown';
    const isMobile = ['android', 'android_x', 'ios'].includes(platform);
    if (isMobile && WebApp.requestFullscreen) {
      WebApp.requestFullscreen();
    }
  }, []);

  // Fetch genres
  useEffect(() => {
    fetchGenres(activeTab === 'movie' ? 'movie' : 'tv').then(setGenres);
  }, [activeTab, fetchGenres, language]);

  // Handle scroll position save and restore without React re-render thrashing
  useEffect(() => {
    if (items.length > 0 || homeSections.length > 0) {
      const savedY = getScrollY ? getScrollY() : 0;
      if (!hasRestoredScrollRef.current && savedY > 0) {
        window.scrollTo(0, savedY);
        hasRestoredScrollRef.current = true;
      }
    }
  }, [items, homeSections, getScrollY]);

  // Save scroll position on scroll directly into non-rendering ref (60/120fps smooth scrolling)
  useEffect(() => {
    let ticking = false;
    const handleScrollSave = () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          setScrollY(window.scrollY);
          ticking = false;
        });
        ticking = true;
      }
    };
    window.addEventListener('scroll', handleScrollSave, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScrollSave);
      setScrollY(window.scrollY);
    };
  }, [setScrollY]);

  const sanitizeSections = useCallback((secs: any[]) => {
    // Client-side backstop for non-Russian UIs: backend filters by lang,
    // this covers stale caches holding unfiltered lists.
    const hideDomestic = isNonRussianLang(language);
    return (secs || []).map((sec: any) => ({
      ...sec,
      items: deduplicateMediaList(
        hideDomestic ? (sec.items || []).filter((it: any) => !isRussianOrigin(it)) : (sec.items || [])
      ),
    }));
  }, [language]);

  const handleLoadMoreCategories = async () => {
    if (loadingMoreCategories) return;
    setLoadingMoreCategories(true);
    try {
      if (WebApp.HapticFeedback) WebApp.HapticFeedback.impactOccurred('light');
      const existingGenreIds = homeSections.map((s: any) => String(s.genreId || s.id)).filter(Boolean);
      const newSections = await fetchAdditionalCategories(activeTab === 'movie' ? 'movie' : 'tv', existingGenreIds, 4);
      if (!newSections || newSections.length === 0) {
        setHasMoreCategories(false);
      } else {
        setHomeSections((prev: any[]) => sanitizeSections([...prev, ...newSections]));
        const loadedIds = new Set([...existingGenreIds, ...newSections.map((s: any) => String(s.genreId || s.id))]);
        const remaining = genres.filter(g => !loadedIds.has(String(g.id)));
        if (remaining.length === 0) {
          setHasMoreCategories(false);
        }
      }
    } catch (err) {
      console.error('Failed to load more categories:', err);
    } finally {
      setLoadingMoreCategories(false);
    }
  };

  // Load content
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      if (items.length > 0 || homeSections.length > 0) {
        return;
      }
    }

    const loadContent = async () => {
      // Инкрементируем поколение запроса: если пользователь сменил таб или фильтр,
      // ответ предыдущего асинхронного вызова будет отброшен без мутации стейта
      const loadSeq = ++loadSeqRef.current;

      try {
        if (searchQuery.trim().length > 0) {
          setIsSearching(true);
          // Отменяем устаревший live-search перед стартом нового
          try { searchAbortRef.current?.abort(); } catch (_) {}
          const ctrl = new AbortController();
          searchAbortRef.current = ctrl;
          try {
            const results = await searchContent(searchQuery, ctrl.signal);
            if (!ctrl.signal.aborted && loadSeq === loadSeqRef.current) {
              setItems(results);
              setHasMoreItems(false);
            }
          } catch (err: any) {
            // Устаревшие отмененные поисковые запросы игнорируются
            if (!ctrl.signal.aborted && loadSeq === loadSeqRef.current) {
              console.error('Failed to search content', err);
              setItems([]);
              setHasMoreItems(false);
            }
          }
        } else if (selectedGenre || sortBy === 'vote_average.desc' || page > 1) {
          setIsSearching(false);
          if (selectedGenre === 'adult') {
            try {
              const randPage = Math.floor(Math.random() * 4);
              const data = await fetchAdultSearch('popular', randPage);
              if (loadSeq !== loadSeqRef.current) return;
              const list = Array.isArray(data) ? data : [];
              const seen = new Set();
              const unique = list.filter((v: any) => {
                if (!v || !v.id || seen.has(v.id)) return false;
                seen.add(v.id);
                return true;
              });
              const shuffled = unique.sort(() => Math.random() - 0.5).slice(0, 15);
              const adultItems = shuffled.map((v: any) => ({
                id: v.id,
                title: v.title,
                poster: v.poster,
                duration: v.duration,
                views: v.views,
                rating: v.rating,
                type: 'adult',
                isAdult: true
              }));
              setItems(adultItems);
              setHasMoreItems(false);
            } catch (err) {
              if (loadSeq === loadSeqRef.current) {
                console.error('Failed to fetch adult content:', err);
                setItems([]);
                setHasMoreItems(false);
              }
            }
          } else {
            const fetchFn = activeTab === 'movie' ? fetchMovies : fetchSeries;
            const results = await fetchFn(page, selectedGenre, sortBy);
            if (loadSeq !== loadSeqRef.current) return;

            if (!results || results.length === 0) {
              setHasMoreItems(false);
              if (page === 1) setItems([]);
            } else {
              setHasMoreItems(results.length >= 12);
              if (page === 1) {
                setItems(results || []);
              } else {
                setItems(prev => {
                  const existingIds = new Set(prev.map(i => i.id));
                  const newItems = (results || []).filter((i: any) => !existingIds.has(i.id));
                  return [...prev, ...newItems];
                });
              }
            }
          }
        } else {
          // Главная лента категорий (12 карточек в секции, кэш 24 часа)
          setIsSearching(false);
          setHasMoreCategories(true);

          const cacheKey = `categorized_home_v9_${activeTab === 'movie' ? 'movie' : 'tv'}_${language}`;
          const cachedSync = clientCache.get(cacheKey) as any[];
          if (Array.isArray(cachedSync) && cachedSync.length > 0) {
            // Мгновенный 0ms рендер из локального кэша
            setHomeSections(sanitizeSections(cachedSync));
            // Фоновое обновление с защитой от перезаписи пользовательских категорий и смены таба
            const targetTab = activeTab;
            fetchCategorizedHome(targetTab === 'movie' ? 'movie' : 'tv', true).then((fresh: any) => {
              if (loadSeq === loadSeqRef.current && Array.isArray(fresh) && fresh.length > 0) {
                setHomeSections((prev: any[]) => {
                  // Сохраняем секции, добавленные пользователем через кнопку «Больше категорий»
                  const freshIds = new Set(fresh.map((s: any) => String(s.id)));
                  const additional = (prev || []).filter((s: any) => !freshIds.has(String(s.id)));
                  return sanitizeSections([...fresh, ...additional]);
                });
              }
            });
          } else {
            const sections = await fetchCategorizedHome(activeTab === 'movie' ? 'movie' : 'tv');
            if (loadSeq === loadSeqRef.current) {
              setHomeSections(sanitizeSections((sections as any[]) || []));
            }
          }
        }
      } catch (err) {
        if (loadSeq === loadSeqRef.current) {
          console.error('Failed to load content', err);
        }
      }
    };

    loadContent();
  }, [activeTab, page, selectedGenre, sortBy, searchQuery, fetchMovies, fetchSeries, searchContent, fetchCategorizedHome, sanitizeSections, language]);

  // Слушатель бесконечной прокрутки (только в режимах фильтрации/поиска при наличии данных)
  useEffect(() => {
    let ticking = false;
    const handleScroll = () => {
      if (loading || isSearching || !hasMoreItems || selectedGenre === 'adult' || (!selectedGenre && sortBy === 'popularity.desc' && !searchQuery)) return;
      
      if (!ticking) {
        window.requestAnimationFrame(() => {
          const scrollYPos = window.scrollY;
          const windowHeight = window.innerHeight;
          const documentHeight = document.documentElement.scrollHeight;
          
          if (scrollYPos + windowHeight >= documentHeight - 100) {
            setPage(p => p + 1);
          }
          ticking = false;
        });
        ticking = true;
      }
    };
    
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [loading, isSearching, hasMoreItems, page, selectedGenre, sortBy, searchQuery]);



  const submitSearch = (raw: string, updateInput = false) => {
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    const sanitized = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 120);
    if (updateInput) {
      setSearchInput(sanitized);
    }
    setSearchQuery(sanitized);
    setPage(1);
  };

  const handleSearchSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    submitSearch(searchInput, true);
  };

  const handleClearSearch = () => {
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    setSearchInput('');
    setSearchQuery('');
    setPage(1);
  };

  // Live search: debounce typing (min 2 chars), instant clear on empty
  const handleSearchInputChange = (val: string) => {
    // Сохраняем пользовательский ввод вместе с пробелами
    setSearchInput(val);
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    const trimmed = val.trim();
    if (trimmed === '') {
      setSearchQuery('');
      setPage(1);
      return;
    }
    if (trimmed.length < 2) return;
    searchDebounceRef.current = setTimeout(() => {
      // Отправляем очищенную строку в API, не мутируя и не обрезая пользовательский searchInput
      submitSearch(val, false);
    }, 400);
  };

  const handleNavigate = useCallback((id: string | number, mediaType: string, country?: string, meta?: any) => {
    if (mediaType === 'adult') {
      navigate(`/adult/${id}`, { state: { title: meta?.title } });
      return;
    }
    const countryQuery = country ? `&country=${country}` : '';
    navigate(`/movie/${id}?type=${mediaType}${countryQuery}`, { state: meta });
  }, [navigate]);

  const isCategorizedMode = !selectedGenre && sortBy === 'popularity.desc' && !isSearching && page === 1;

  return (
    <div 
      className="px-3 sm:px-4 pb-20"
      style={{ paddingTop: 'calc(0.75rem + env(safe-area-inset-top))' }}
    >

      {/* Semantic H1 for SEO */}
      <h1 className="sr-only">MediaBox</h1>

      {/* Поисковая строка: постоянно встроена в верхней части каталога (Mobile + Desktop) */}
      <div className="mb-3 flex items-center h-11 rounded-xl border border-white/10 bg-[var(--hint-color)] px-3 shadow-md">
        <span className="pr-2 text-sm opacity-60 select-none">🔍</span>
        <input 
          type="text" 
          placeholder={t('searchPlaceholder')} 
          value={searchInput}
          maxLength={120}
          onChange={(e) => handleSearchInputChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
              handleSearchSubmit();
            } else if (e.key === 'Escape') {
              (e.target as HTMLInputElement).blur();
              handleClearSearch();
            }
          }}
          className="w-full py-1.5 pr-2 outline-none font-medium border-none bg-transparent text-sm min-w-0 text-[var(--text-color)] placeholder:text-[var(--text-color)] placeholder:opacity-50"
        />
        {(Boolean(searchInput) || Boolean(searchQuery)) && (
          <button
            type="button"
            onClick={() => {
              handleClearSearch();
              setIsSearchOpen(false);
            }}
            className="p-1 text-base opacity-70 hover:opacity-100 transition-opacity cursor-pointer text-[var(--text-color)] shrink-0"
            aria-label="Clear search"
          >
            ✕
          </button>
        )}
      </div>

      {/* Top Leaderboard Banner (Adaptive 728x90 Desktop / 320x50 Mobile) */}
      <MovieBottomBanner className="my-2" slotId="home-top" />

      {/* Filters (hidden when searching) */}
      {!isSearching && (
        <div className="grid grid-cols-2 gap-2 mb-3">
          {/* Genre Dropdown */}
          <select 
            className="w-full h-11 px-3 rounded-xl outline-none text-sm border-none appearance-none font-medium shadow-sm cursor-pointer"
            style={{ backgroundColor: 'var(--hint-color)', color: 'var(--text-color)' }}
            value={selectedGenre}
            onChange={(e) => { setSelectedGenre(e.target.value); setPage(1); }}
          >
            <option value="">{t('allGenres')}</option>
            <option value="trending">{t('trending') || 'Popular'}</option>
            <option value="adult">{t('adultCategory') || '18+'}</option>
            {genres.map(g => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>

          {/* Top IMDb Filter Button */}
          <button
            onClick={() => {
              const nextSort = sortBy === 'vote_average.desc' ? 'popularity.desc' : 'vote_average.desc';
              setSortBy(nextSort);
              setItems([]);
              setPage(1);
            }}
            className={`w-full h-11 px-3 rounded-xl text-sm font-black transition-all flex items-center justify-center gap-1.5 shadow-sm active:scale-98 ${
              sortBy === 'vote_average.desc' 
                ? 'shadow-md scale-[1.01]' 
                : 'opacity-90'
            }`}
            style={{
              backgroundColor: sortBy === 'vote_average.desc' ? '#f59e0b' : 'var(--hint-color)',
              color: sortBy === 'vote_average.desc' ? '#000000' : 'var(--text-color)'
            }}
          >
            ⭐ Top IMDb
          </button>
        </div>
      )}

      {/* Top Stories Bar (Facebook / Instagram style stories for trailers) */}
      <TrailerStoriesBar onOpenFeed={(trailerId, idx) => setModalTrailerTarget({ id: trailerId, index: idx })} />

          {/* MODE 1: Categorized Home Feed (12 cards per genre section in distinct framed containers) */}
          {isCategorizedMode ? (
            <div className="space-y-4 w-full">
              {continueWatching.length > 0 && (
                <section className="w-full bg-neutral-900/60 border border-white/10 rounded-2xl p-4 sm:p-5 shadow-lg">
                  <div className="flex items-center gap-2.5 mb-4 pb-3 border-b border-white/10">
                    <span className="text-base sm:text-lg font-extrabold tracking-tight text-white">
                      🕒 {t('continueWatching') || 'Продолжить просмотр'}
                    </span>
                  </div>
                  <div className="flex gap-3 overflow-x-auto hide-scrollbar pb-1">
                    {continueWatching.map((item: any) => (
                      <div key={`${item.type || 'movie'}_${item.id}`} className="w-[104px] sm:w-[128px] shrink-0">
                        <MovieCard
                          item={item}
                          mediaType={item.type === 'series' ? 'series' : 'movie'}
                          comingSoonText={t('comingSoon') || '...'}
                          onNavigate={handleNavigate}
                        />
                      </div>
                    ))}
                  </div>
                </section>
              )}
              {homeSections.map((section: any, sIdx: number) => {
                return (
                <div 
                  key={section.id} 
                  className="w-full bg-neutral-900/60 dark:bg-gray-800/60 border border-white/10 rounded-2xl p-4 sm:p-5 shadow-lg transition-all hover:border-white/20"
                  style={sIdx === 0 ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 1600px' }}
                >
                  <div className="flex items-center mb-4 pb-3 border-b border-white/10">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (WebApp.HapticFeedback) WebApp.HapticFeedback.impactOccurred('light');
                        const targetGenre = section.genreId || (section.id === 'trending' ? 'trending' : String(section.id || ''));
                        if (targetGenre) {
                          setSelectedGenre(targetGenre);
                          setPage(1);
                          window.scrollTo({ top: 0, behavior: 'smooth' });
                        }
                      }}
                      className="group inline-flex items-center gap-2.5 px-3.5 py-1.5 sm:px-4 sm:py-2 rounded-xl bg-white/10 hover:bg-blue-600/20 border border-white/15 hover:border-blue-500/40 text-left transition-all active:scale-[0.96] shadow-sm hover:shadow-md cursor-pointer"
                      title={section.genreId ? `${section.name} — ${t('showMore') || 'More'}` : section.name}
                    >
                      <span className="w-2 h-4 sm:w-2.5 sm:h-5 rounded-full bg-gradient-to-b from-blue-500 to-indigo-600 shadow-sm transition-transform group-hover:scale-110 shrink-0"></span>
                      <span className="text-base sm:text-lg font-extrabold tracking-tight text-white group-hover:text-blue-300 transition-colors flex items-center gap-1.5">
                        <span>{section.name}</span>
                        <span className="text-sm sm:text-base text-gray-400 group-hover:text-blue-300 group-hover:translate-x-0.5 transition-all font-bold">›</span>
                      </span>
                    </button>
                  </div>

                  {/* 12-Card Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 sm:gap-4 w-full">
                    {section.items.slice(0, 12).map((item: any) => (
                      <MovieCard
                        key={`${item.type || activeTab}_${item.id}`}
                        item={item}
                        mediaType={activeTab === 'series' ? 'series' : 'movie'}
                        comingSoonText={t('comingSoon') || '...'}
                        onNavigate={handleNavigate}
                      />
                    ))}
                  </div>
                  {sIdx === 1 && (
                    <div className="my-6">
                      <BannerAd />
                    </div>
                  )}
                  {sIdx === 2 && (
                    <div className="my-6">
                      <MovieBottomBanner slotId="home-feed-mid" className="my-2" />
                    </div>
                  )}
                </div>
              );})}

              {/* Load more categories button */}
              {hasMoreCategories && (
                <div className="pt-3 pb-8 flex justify-center">
                  <button
                    type="button"
                    onClick={handleLoadMoreCategories}
                    disabled={loadingMoreCategories}
                    className="group inline-flex items-center justify-center gap-2.5 px-6 py-3.5 rounded-2xl bg-neutral-800/80 hover:bg-neutral-700/80 active:scale-[0.97] border border-white/15 hover:border-blue-500/40 text-white font-bold text-sm sm:text-base shadow-lg transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {loadingMoreCategories ? (
                      <>
                        <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        <span>{t('loading') || 'Загрузка...'}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-blue-400 group-hover:scale-110 transition-transform">➕</span>
                        <span>{t('moreCategories') || 'Больше категорий'}</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* MODE 2: Single Genre or Search Mode Grid */
            <div className="w-full animate-fade-in space-y-4">
              {(selectedGenre || sortBy === 'vote_average.desc') && !isSearching && (
                <div className="flex items-center justify-between p-3.5 sm:p-4 rounded-2xl bg-neutral-900/80 border border-white/10 shadow-md">
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="w-2.5 h-6 sm:h-7 rounded-full bg-gradient-to-b from-blue-500 to-indigo-600 shadow-sm shrink-0"></span>
                    <div className="min-w-0">
                      <p className="text-[11px] uppercase tracking-wider font-black text-blue-400 opacity-90 leading-none mb-1">
                        {selectedGenre ? (t('categoryBadge') || 'Category') : (t('topImdb') || 'Rating')}
                      </p>
                      <h2 className="text-base sm:text-lg font-black text-white truncate">
                        {currentFilterLabel}
                      </h2>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (WebApp.HapticFeedback) WebApp.HapticFeedback.impactOccurred('light');
                      setSelectedGenre('');
                      setSortBy('popularity.desc');
                      setPage(1);
                    }}
                    className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 active:scale-95 text-xs font-bold text-white transition-all shrink-0 cursor-pointer flex items-center gap-1.5 border border-white/10"
                  >
                    <span>←</span>
                    <span>{t('allCategories') || 'All Categories'}</span>
                  </button>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 sm:gap-4 w-full">
                {selectedGenre === 'adult' && (
                  <div 
                    onClick={() => {
                      if (WebApp?.HapticFeedback) WebApp.HapticFeedback.impactOccurred('medium');
                      const adultSiteUrl = 'https://moviemaniak5555.xyz/?app=adult';

                      if (WebApp?.openLink && WebApp.platform !== 'unknown') {
                        WebApp.openLink(adultSiteUrl);
                      } else {
                        window.open(adultSiteUrl, '_blank', 'noopener,noreferrer');
                      }
                    }}
                    className="flex flex-col gap-2 cursor-pointer group relative z-10 card-hover rounded-xl text-center"
                  >
                    <div className="relative overflow-hidden rounded-xl shadow-lg aspect-[2/3] bg-gradient-to-br from-red-600/90 via-pink-700/80 to-purple-900/90 border border-red-500/30 flex flex-col items-center justify-center p-3 text-white">
                      <div className="w-12 h-12 rounded-full bg-black/40 border border-white/20 flex items-center justify-center text-sm font-black tracking-wider mb-2 shadow-inner group-hover:scale-110 transition-transform">
                        {t('adultCategory') || '18+'}
                      </div>
                      <span className="font-black text-xs sm:text-sm uppercase tracking-wide leading-tight">
                        {t('moreOnAdultSite') || '18+'}
                      </span>
                      <p className="text-[10px] opacity-80 mt-1 leading-tight">
                        {t('thousandsAdultVideos') || ''}
                      </p>
                      <div className="mt-3 px-3 py-1.5 rounded-lg bg-white text-black font-extrabold text-xs shadow-md group-hover:bg-red-50 transition-colors">
                        {t('goToSite') || 'Enter →'}
                      </div>
                    </div>
                  </div>
                )}
                {items.map((item) => (
                  <MovieCard
                    key={`${item.type || activeTab}_${item.id}`}
                    item={item}
                    mediaType={activeTab === 'series' ? 'series' : 'movie'}
                    comingSoonText={t('comingSoon') || '...'}
                    onNavigate={handleNavigate}
                  />
                ))}
                {selectedGenre === 'adult' && (
                  <div className="col-span-full my-2">
                    <MovieBottomBanner slotId="genre-feed" className="my-2" />
                  </div>
                )}
              </div>
            </div>
          )}
          
          {loading && (isCategorizedMode ? homeSections.length === 0 : items.length === 0) && (
            <div className="py-4">
              <PosterGridSkeleton count={12} />
            </div>
          )}

          {loading && (items.length > 0 || homeSections.length > 0) && (
            <div className="text-center mt-6 mb-6 opacity-80 font-medium">{t('loading')}</div>
          )}

          {!loading && (isCategorizedMode ? homeSections.length === 0 : items.length === 0) && (
            <div className="text-center mt-12 opacity-80 flex flex-col items-center gap-2">
              <span className="text-4xl">🎬</span>
              <p>{t('notFound')}</p>
            </div>
          )}

          {/* Infinite Scroll Indicator */}
          {!isCategorizedMode && items.length > 0 && (
            <div className="h-10 w-full mt-4 flex items-center justify-center">
              {loading && <div className="w-8 h-8 border-4 border-[var(--button-color)] border-t-transparent rounded-full animate-spin"></div>}
            </div>
          )}
      {/* Fullscreen Stories Trailer Feed Modal */}
      {modalTrailerTarget !== null && (
        <TrailerFeed
          isModal={true}
          initialTrailerId={modalTrailerTarget.id}
          initialIndex={modalTrailerTarget.index}
          onClose={() => {
            setModalTrailerTarget(null);
            window.dispatchEvent(new CustomEvent('mb_trailer_viewed'));
          }}
        />
      )}
    </div>
  );
}
