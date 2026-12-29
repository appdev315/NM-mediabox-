import { useEffect, Suspense, lazy, type ReactNode } from 'react';
import { BrowserRouter, Routes, Route, Link, useLocation, useNavigate, Navigate } from 'react-router-dom';
import { App as CapacitorApp } from '@capacitor/app';
import { WebApp } from './telegram';
import { useLanguage } from './context/LanguageContext';
import { triggerViewportExpand } from './hooks/useViewportExpand';
import { isDataSaverMode } from './hooks/useApi';

import { GlobalAudioPlayer } from './components/GlobalAudioPlayer';
import { AudioPlayerProvider } from './context/AudioPlayerContext';
import { Home } from './pages/Home';

// Lazy-loaded routes for code-splitting and bundle size reduction
const Movie = lazy(() => import('./pages/Movie').then(m => ({ default: m.Movie })));
const Profile = lazy(() => import('./pages/Profile').then(m => ({ default: m.Profile })));
const Favorites = lazy(() => import('./pages/Favorites').then(m => ({ default: m.Favorites })));
const Music = lazy(() => import('./pages/Music').then(m => ({ default: m.Music })));
const Radio = lazy(() => import('./pages/Radio').then(m => ({ default: m.Radio })));
const MediaBoxTv = lazy(() => import('./pages/MediaBoxTv').then(m => ({ default: m.MediaBoxTv })));
const Adult = lazy(() => import('./pages/Adult').then(m => ({ default: m.Adult })));
const AdultVideo = lazy(() => import('./pages/AdultVideo').then(m => ({ default: m.AdultVideo })));
const AdultFavorites = lazy(() => import('./pages/AdultFavorites').then(m => ({ default: m.AdultFavorites })));

import { ThemeProvider } from './context/ThemeContext';
import { HomeStateProvider, useHomeState } from './context/HomeStateContext';
import { TvPlayerProvider } from './context/TvPlayerContext';
import { AdProvider } from './context/AdManager';
import { useNetworkStatus } from './hooks/useNetworkStatus';
import { FloatingTitle } from './components/FloatingTitle';
import { ErrorBoundary } from './components/ErrorBoundary';
import { trackVisit } from './utils/analytics';
import { isSmartTvBrowser } from './utils/mediaUtils';
import { AdultAdManager } from './components/AdultAdManager';

function NetworkBanner() {
  const { isOnline } = useNetworkStatus();
  const { t } = useLanguage();
  if (isOnline) return null;

  return (
    <div className="bg-amber-600 text-white text-xs font-semibold text-center py-1 px-3 w-full z-50 sticky top-0">
      {t('offlineBanner') || '📡 Connection partially unavailable — using local cache'}
    </div>
  );
}

function DeepLinkHandler({ isAdultApp }: { isAdultApp: boolean }) {
  const navigate = useNavigate();
  
  useEffect(() => {
    const startParam = WebApp.initDataUnsafe?.start_param;
    if (startParam) {
      if (startParam === 'vip' && !isAdultApp) {
         // It used to redirect to /adult, but now adult is a different app.
         // We might just send them to profile in Main app so they can see the link
         navigate(`/profile`, { replace: true });
      } else if (startParam.includes('_') && !isAdultApp) {
        const sepIdx = startParam.indexOf('_');
        const type = startParam.slice(0, sepIdx);
        const id = startParam.slice(sepIdx + 1);
        // Хвостовой разделитель (например «movie_») давал пустой id — URL не совпадал
        // с роутом /movie/:id и рендерился пустой экран
        if (id) {
          navigate(`/movie/${id}?type=${type}`, { replace: true });
        }
      } else if (!isAdultApp && startParam) {
        navigate(`/movie/${startParam}`, { replace: true });
      }
    }
  }, [navigate, isAdultApp]);

  return null;
}

function BottomNav({ isAdultApp = false }: { isAdultApp?: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useLanguage();
  const homeState = useHomeState();
  
  if (location.pathname.includes('/movie/') || location.pathname.startsWith('/adult/')) return null;

  if (isAdultApp) {
    const isFav = location.pathname === '/adult/favorites';
    const toUrl = isFav ? '/adult' : '/adult/favorites';
    return (
      <div 
        className="fixed bottom-0 left-0 right-0 flex justify-around p-3 border-t z-40"
        style={{ backgroundColor: 'var(--bg-color)', borderColor: 'var(--hint-color)' }}
      >
        <Link 
          to={toUrl} 
          className="font-bold transition-opacity opacity-100 flex items-center justify-center w-full"
          style={{ color: isFav ? 'var(--button-color)' : 'var(--text-color)' }}
        >
          {isFav ? t('home') : t('myFavorites')}
        </Link>
      </div>
    );
  }

  const { activeTab, setActiveTab, setIsSearchOpen, isSearching, searchQuery } = homeState;

  const isHome = location.pathname === '/' || location.pathname === '/movies';
  const isSearchActive = isHome && (isSearching || Boolean(searchQuery));
  const isMovieActive = isHome && activeTab === 'movie' && !isSearchActive;
  const isSeriesActive = isHome && activeTab === 'series' && !isSearchActive;
  const isMusicActive = location.pathname === '/music';
  const isRadioActive = location.pathname === '/radio';
  const isTvActive = location.pathname.startsWith('/tv');
  const isFavActive = location.pathname === '/favorites';
  const isProfileActive = location.pathname === '/profile';

  const navItems = [
    {
      id: 'movies',
      label: t('movies') || 'Фильмы',
      isActive: isMovieActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"></rect>
          <line x1="7" y1="2" x2="7" y2="22"></line>
          <line x1="17" y1="2" x2="17" y2="22"></line>
          <line x1="2" y1="12" x2="22" y2="12"></line>
          <line x1="2" y1="7" x2="7" y2="7"></line>
          <line x1="2" y1="17" x2="7" y2="17"></line>
          <line x1="17" y1="17" x2="22" y2="17"></line>
          <line x1="17" y1="7" x2="22" y2="7"></line>
        </svg>
      ),
      onClick: () => {
        if (!isHome) navigate('/');
        setActiveTab('movie');
        setIsSearchOpen(false);
        if (isHome) window.scrollTo({ top: 0, behavior: 'auto' });
      }
    },
    {
      id: 'series',
      label: t('series') || 'Сериалы',
      isActive: isSeriesActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="7" width="20" height="15" rx="2" ry="2"></rect>
          <polyline points="17 2 12 7 7 2"></polyline>
        </svg>
      ),
      onClick: () => {
        if (!isHome) navigate('/');
        setActiveTab('series');
        setIsSearchOpen(false);
        if (isHome) window.scrollTo({ top: 0, behavior: 'auto' });
      }
    },
    {
      id: 'music',
      label: t('tab_music') || 'Музыка',
      isActive: isMusicActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 18V5l12-2v13"></path>
          <circle cx="6" cy="18" r="3"></circle>
          <circle cx="18" cy="16" r="3"></circle>
        </svg>
      ),
      onClick: () => navigate('/music')
    },
    {
      id: 'radio',
      label: t('tab_radio') || 'Радио',
      isActive: isRadioActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="2"></circle>
          <path d="M16.24 7.76a6 6 0 0 1 0 8.49m-8.48-.01a6 6 0 0 1 0-8.49m11.31-2.82a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14"></path>
        </svg>
      ),
      onClick: () => navigate('/radio')
    },
    {
      id: 'favorites',
      label: t('myFavorites') || 'Избранное',
      isActive: isFavActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
        </svg>
      ),
      onClick: () => navigate('/favorites')
    },
    {
      id: 'tv',
      label: t('tvShort') || 'ТВ',
      isActive: isTvActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="7" width="20" height="15" rx="2" ry="2"></rect>
          <polyline points="17 2 12 7 7 2"></polyline>
          <line x1="12" y1="17" x2="12" y2="21"></line>
          <line x1="8" y1="21" x2="16" y2="21"></line>
        </svg>
      ),
      onClick: () => navigate('/tv')
    },
    {
      id: 'profile',
      label: t('profile') || 'Профиль',
      isActive: isProfileActive,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
          <circle cx="12" cy="7" r="4"></circle>
        </svg>
      ),
      onClick: () => navigate('/profile')
    }
  ];

  return (
    <nav 
      className="fixed bottom-0 left-0 right-0 border-t z-40 flex items-center justify-around px-0.5 py-1"
      style={{ 
        backgroundColor: 'var(--bg-color)', 
        borderColor: 'var(--hint-color)',
        paddingBottom: 'calc(0.4rem + env(safe-area-inset-bottom))'
      }}
      aria-label="Bottom navigation"
    >
      {navItems.map(item => (
        <button
          key={item.id}
          type="button"
          onClick={item.onClick}
          aria-label={item.label}
          aria-current={item.isActive ? 'page' : undefined}
          className="flex-1 flex flex-col items-center justify-center py-1 gap-0.5 text-[10px] font-semibold transition-all cursor-pointer active:scale-95 border-none bg-transparent"
          style={{
            color: item.isActive ? 'var(--button-color)' : 'var(--text-color)',
            opacity: item.isActive ? 1 : 0.6
          }}
        >
          {item.icon}
          {/* Лейбл только у активного таба: 7 вкладок с текстом не влазят на 360px */}
          {item.isActive && <span className="leading-none whitespace-nowrap">{item.label}</span>}
        </button>
      ))}
    </nav>
  );
}

function HardwareBackButtonHandler() {
  const navigate = useNavigate();
  const location = useLocation();
  const { selectedGenre, setSelectedGenre, searchQuery, setSearchQuery, isSearching, isSearchOpen, setIsSearchOpen } = useHomeState();

  // Telegram WebApp BackButton sync
  useEffect(() => {
    try {
      if (WebApp && WebApp.BackButton) {
        const isRoot = location.pathname === '/' || location.pathname === '/movies' || location.pathname === '/adult';
        const hasActiveFilter = (location.pathname === '/' || location.pathname === '/movies') && 
          (Boolean(selectedGenre) || Boolean(searchQuery) || isSearching || isSearchOpen);

        if (isRoot && !hasActiveFilter) {
          WebApp.BackButton.hide();
        } else {
          WebApp.BackButton.show();
          const handleBack = () => {
            if (hasActiveFilter) {
              setSelectedGenre('');
              setSearchQuery('');
              setIsSearchOpen(false);
            } else if (window.history.length > 1) {
              navigate(-1);
            } else {
              navigate(location.pathname.startsWith('/adult') ? '/adult' : '/');
            }
          };
          WebApp.BackButton.onClick(handleBack);
          return () => {
            WebApp.BackButton.offClick(handleBack);
          };
        }
      }
    } catch (e) {
      console.warn('[BackButton] WebApp BackButton error:', e);
    }
  }, [location.pathname, navigate, selectedGenre, searchQuery, isSearching, isSearchOpen, setSelectedGenre, setSearchQuery, setIsSearchOpen]);

  // Capacitor Android hardware back button
  useEffect(() => {
    let listenerHandle: any = null;
    let cancelled = false;
    try {
      CapacitorApp.addListener('backButton', ({ canGoBack }) => {
        const isRoot = location.pathname === '/' || location.pathname === '/movies' || location.pathname === '/adult';
        const hasActiveFilter = (location.pathname === '/' || location.pathname === '/movies') && 
          (Boolean(selectedGenre) || Boolean(searchQuery) || isSearching || isSearchOpen);

        if (hasActiveFilter) {
          setSelectedGenre('');
          setSearchQuery('');
          setIsSearchOpen(false);
        } else if (isRoot) {
          CapacitorApp.exitApp();
        } else if (canGoBack) {
          navigate(-1);
        } else {
          navigate(location.pathname.startsWith('/adult') ? '/adult' : '/');
        }
      }).then(handle => {
        if (cancelled) {
          try { handle.remove(); } catch (_) {}
          return;
        }
        listenerHandle = handle;
      });
    } catch (e) {
      console.warn('[BackButton] Capacitor listener setup error:', e);
    }

    return () => {
      cancelled = true;
      if (listenerHandle && listenerHandle.remove) {
        listenerHandle.remove();
      }
    };
  }, [location.pathname, navigate, selectedGenre, searchQuery, isSearching, isSearchOpen, setSelectedGenre, setSearchQuery, setIsSearchOpen]);

  return null;
}

function MainAppAdultAdWatcher() {
  const location = useLocation();
  if (!location.pathname.startsWith('/adult')) return null;
  return <AdultAdManager />;
}

// ErrorBoundary с ключом по роуту: одна неудачная загрузка lazy-чанка
// не должна вешать все разделы до перезагрузки страницы.
function LocationKeyedErrorBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  return <ErrorBoundary key={location.pathname}>{children}</ErrorBoundary>;
}

function MainApp() {
  return (
    <BrowserRouter>
      <TvPlayerProvider>
        <MainAppAdultAdWatcher />
        <DeepLinkHandler isAdultApp={false} />
        <HardwareBackButtonHandler />
        <NetworkBanner />
        <div className="pb-24 min-h-screen relative flex flex-col">
          <LocationKeyedErrorBoundary>
            <Suspense fallback={<div className="min-h-[50vh] flex items-center justify-center"><div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" /></div>}>
              <Routes>
                <Route path="/" element={<Home />} />
                <Route path="/movies" element={<Home />} />
                <Route path="/movie/:id" element={<Movie />} />
                <Route path="/music" element={<Music />} />
                <Route path="/radio" element={<Radio />} />
                <Route path="/tv" element={<MediaBoxTv />} />
                <Route path="/adult" element={<Adult />} />
                <Route path="/adult/:id" element={<AdultVideo />} />
                <Route path="/adult/favorites" element={<AdultFavorites />} />
                <Route path="/profile" element={<Profile />} />
                <Route path="/favorites" element={<Favorites />} />
                {/* Catch-all: неизвестный URL вместо пустого экрана ведёт на главную */}
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </LocationKeyedErrorBoundary>
        </div>
        <BottomNav isAdultApp={false} />
        <FloatingTitle />
        <GlobalAudioPlayer />
      </TvPlayerProvider>
    </BrowserRouter>
  );
}

function AdultApp() {
  return (
    <BrowserRouter>
      <AdultAdManager />
      <DeepLinkHandler isAdultApp={true} />
      <HardwareBackButtonHandler />
      <NetworkBanner />
      <div className="pb-16 min-h-screen relative">
        <LocationKeyedErrorBoundary>
          <Suspense fallback={<div className="min-h-[50vh] flex items-center justify-center"><div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" /></div>}>
            <Routes>
              <Route path="/" element={<Adult />} />
              <Route path="/adult" element={<Adult />} />
              <Route path="/adult/:id" element={<AdultVideo />} />
              <Route path="/adult/favorites" element={<AdultFavorites />} />
              <Route path="/profile" element={<Profile />} />
              <Route path="/favorites" element={<AdultFavorites />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </LocationKeyedErrorBoundary>
      </div>
      <BottomNav isAdultApp={true} />
      <FloatingTitle />
    </BrowserRouter>
  );
}

export default function App() {
  useEffect(() => {
    WebApp.ready();
    WebApp.expand();
    trackVisit();

    // PWA Launch Queue consumer: when user clicks desktop shortcut/icon while app is open,
    // the OS brings this window to focus without destroying audio context or triggering full reloads.
    if ('launchQueue' in window && 'setConsumer' in (window as any).launchQueue) {
      (window as any).launchQueue.setConsumer((launchParams: any) => {
        console.debug('[PWA] launchQueue consumer triggered with targetURL:', launchParams?.targetURL);
        window.dispatchEvent(new CustomEvent('pwa-window-focused'));
      });
    }

    try {
      if (WebApp.setBackgroundColor) WebApp.setBackgroundColor('#17212b');
      if (WebApp.setHeaderColor) WebApp.setHeaderColor('#17212b');
    } catch (e) {
      console.debug('[WebApp] Color config skipped:', e);
    }

    const isTelegram = Boolean(WebApp?.platform && WebApp.platform !== 'unknown');
    if (!isTelegram) return;

    let appViewportTimers: ReturnType<typeof setTimeout>[] = [];

    // Clean viewport realignment using official Telegram WebApp viewportChanged event
    const handleViewportChange = () => {
      triggerViewportExpand();
      
      // Clear previous pending timers
      appViewportTimers.forEach(clearTimeout);
      appViewportTimers = [];

      // Stepped cascade to ensure full expansion after keyboard closing animation (300-600ms)
      [100, 300, 600].forEach(delay => {
        const timer = setTimeout(() => {
          triggerViewportExpand();
          if (window.visualViewport && window.visualViewport.height >= window.innerHeight - 10) {
            appViewportTimers.forEach(clearTimeout);
            appViewportTimers = [];
          }
        }, delay);
        appViewportTimers.push(timer);
      });
    };

    // When virtual keyboard closes on inputs, recalculate layout without jumping to top
    const handleFocusOut = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
        requestAnimationFrame(() => {
          // Only trigger if focus actually moved outside inputs (not switching between inputs)
          const activeTag = document.activeElement?.tagName;
          if (!activeTag || !['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) {
            handleViewportChange();
          }
        });
      }
    };

    const handleVisualViewportResize = () => {
      if (window.visualViewport && window.visualViewport.height >= window.innerHeight - 50) {
        handleViewportChange();
      }
    };

    try {
      if (WebApp.onEvent) {
        WebApp.onEvent('viewportChanged', handleViewportChange);
      }
    } catch (e) {
      console.debug('[WebApp] viewportChanged listener skipped:', e);
    }

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', handleVisualViewportResize);
    }
    document.addEventListener('focusout', handleFocusOut);

    return () => {
      appViewportTimers.forEach(clearTimeout);
      try {
        if (WebApp.offEvent) {
          WebApp.offEvent('viewportChanged', handleViewportChange);
        }
      } catch (e) {
        console.debug('[WebApp] offEvent skipped:', e);
      }
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', handleVisualViewportResize);
      }
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  const hostname = window.location.hostname;
  const isAdultDomain = window.location.hostname === 'moviemaniak5555.xyz' || (hostname === 'localhost' && window.location.port === '3001');
  const isAdultQuery = window.location.href.includes('app=adult');
  
  const isAdultApp = isAdultDomain || isAdultQuery;
  
  // Use a simple title since we can't easily use t() here without wrapping the component
  useEffect(() => {
    document.title = isAdultApp ? 'Secret Room 🍓' : 'MediaBox 🍿';
  }, [isAdultApp]);

  // Keep the low-power profile (index.html sets it pre-paint) in sync when the
  // network changes mid-session (Wi-Fi -> 3G etc.), instead of blur-janking.
  useEffect(() => {
    const syncPerfProfile = () => {
      try {
        const c: any = (navigator as any).connection || (navigator as any).mozConnection || (navigator as any).webkitConnection;
        const slowNet = !!c && (c.saveData || c.effectiveType === 'slow-2g' || c.effectiveType === '2g' || c.effectiveType === '3g');
        const weakCpu = (navigator.hardwareConcurrency || 8) <= 2 || ((navigator as any).deviceMemory || 8) <= 2;
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        // ТВ-браузер: perf-low задан pre-paint в index.html, здесь не снимаем,
        // иначе toggle по network/cpu вернёт backdrop-blur уже после старта.
        const isTvBrowser = isSmartTvBrowser();
        document.documentElement.classList.toggle('perf-low', !!(slowNet || weakCpu || reduced || isTvBrowser));
      } catch (_) {}
    };
    syncPerfProfile();
    const c: any = (navigator as any).connection || (navigator as any).mozConnection || (navigator as any).webkitConnection;
    c?.addEventListener?.('change', syncPerfProfile);
    return () => c?.removeEventListener?.('change', syncPerfProfile);
  }, []);

  // Прогрев ТВ-чанков на idle: первый тап по «ТВ» иначе платит скачивание и парсинг
  // tvSchedule (~364 КБ) в момент клика. На saveData/2g и в Adult-приложении пропускаем.
  useEffect(() => {
    if (isAdultApp || isDataSaverMode()) return;
    let idleId: number | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const warm = () => {
      void Promise.allSettled([
        import('./pages/MediaBoxTv'),
        import('./utils/tvSchedule'),
        import('./components/MediaBoxTvPlayer'),
      ]);
    };
    const w = window as any;
    if (typeof w.requestIdleCallback === 'function') {
      idleId = w.requestIdleCallback(warm, { timeout: 4000 });
    } else {
      timeoutId = setTimeout(warm, 1500);
    }
    return () => {
      if (idleId !== undefined && typeof w.cancelIdleCallback === 'function') w.cancelIdleCallback(idleId);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    };
  }, [isAdultApp]);

  return (
    <ErrorBoundary>
      <ThemeProvider>
        <AudioPlayerProvider>
          <HomeStateProvider>
            <AdProvider>
              <>
                {isAdultApp ? <AdultApp /> : <MainApp />}
              </>
            </AdProvider>
          </HomeStateProvider>
        </AudioPlayerProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
