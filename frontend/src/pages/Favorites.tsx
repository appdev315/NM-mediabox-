import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLanguage } from '../context/LanguageContext';
import { useAudioPlayer } from '../context/AudioPlayerContext';
import { EXPRESS_API_BASE } from '../hooks/useApi';
import { Header } from '../components/Header';
import { WebApp } from '../telegram';
import React from 'react';

import { favoritesManager } from '../utils/favoritesManager';
import { audioOfflineManager } from '../utils/audioOfflineManager';
import { prewarmStream } from '../utils/streamPreloader';
import { AvailBadge } from '../components/AvailBadge';

export function Favorites() {
  const { t } = useLanguage();
  const navigate = useNavigate();

  const [activeTab, setActiveTab] = useState('movie');
  const [mode, setMode] = useState<'favorites' | 'history'>('history');
  // Порционная отрисовка: тяжёлые списки не рендерим целиком в DOM.
  const [visibleCount, setVisibleCount] = useState(60);
  
  const [favMovies, setFavMovies] = useState<any[]>([]);
  const [favSeries, setFavSeries] = useState<any[]>([]);
  const [favRadio, setFavRadio] = useState<any[]>([]);
  const [favMusic, setFavMusic] = useState<any[]>([]);

  const [historyMovies, setHistoryMovies] = useState<any[]>([]);
  const [historySeries, setHistorySeries] = useState<any[]>([]);
  const [historyRadio, setHistoryRadio] = useState<any[]>([]);
  const [historyMusic, setHistoryMusic] = useState<any[]>([]);

  // Player states
  const { playTrack, currentTrack, isPlaying, stop, togglePlayPause, isTrackUnplayable } = useAudioPlayer();

  const loadData = () => {
    // Instant 0ms load from LocalStorage
    setFavMovies(favoritesManager.getLocal('movie'));
    setFavSeries(favoritesManager.getLocal('series'));
    setFavRadio(favoritesManager.getLocal('radio'));
    setFavMusic(favoritesManager.getLocal('music'));

    setHistoryMovies(favoritesManager.getHistory('movie'));
    setHistorySeries(favoritesManager.getHistory('series'));
    setHistoryRadio(favoritesManager.getHistory('radio'));
    setHistoryMusic(favoritesManager.getHistory('music'));
  };

  useEffect(() => {
    loadData();
    // Неблокирующая гидрация закладок и истории из облака D1.
    // cancelled-флаг: компонент мог размонтироваться, пока запросы в полёте, —
    // без него поздний ответ писал состояние в уже уничтоженное дерево.
    let cancelled = false;
    const applyIfMounted = (
      promise: Promise<any[]>,
      setter: React.Dispatch<React.SetStateAction<any[]>>
    ) => {
      promise.then((items) => {
        if (!cancelled) setter(items);
      }).catch(() => {});
    };
    applyIfMounted(favoritesManager.hydrateFromCloud('movie'), setFavMovies);
    applyIfMounted(favoritesManager.hydrateFromCloud('series'), setFavSeries);
    applyIfMounted(favoritesManager.hydrateFromCloud('radio'), setFavRadio);
    applyIfMounted(favoritesManager.hydrateFromCloud('music'), setFavMusic);
    applyIfMounted(favoritesManager.hydrateHistoryFromCloud('movie'), setHistoryMovies);
    applyIfMounted(favoritesManager.hydrateHistoryFromCloud('series'), setHistorySeries);
    applyIfMounted(favoritesManager.hydrateHistoryFromCloud('radio'), setHistoryRadio);
    applyIfMounted(favoritesManager.hydrateHistoryFromCloud('music'), setHistoryMusic);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setVisibleCount(60);
  }, [activeTab, mode]);

  const removeItem = (e: React.MouseEvent, id: string | number, type: 'movie' | 'series' | 'radio' | 'music', audioUrl?: string) => {
    e.stopPropagation();
    if (mode === 'favorites') {
      const updated = favoritesManager.remove(type, id);
      if (type === 'movie') setFavMovies(updated);
      else if (type === 'series') setFavSeries(updated);
      else if (type === 'radio') setFavRadio(updated);
      else if (type === 'music') {
        setFavMusic(updated);
        // Вычищаем удалённый трек из оффлайн-кэша памяти устройства (по URL и ID)
        audioOfflineManager.removeTrackAudio(audioUrl || '', String(id)).catch(() => {});
      }
    } else {
      const updated = favoritesManager.removeHistory(type, id);
      if (type === 'movie') setHistoryMovies(updated);
      else if (type === 'series') setHistorySeries(updated);
      else if (type === 'radio') setHistoryRadio(updated);
      else if (type === 'music') setHistoryMusic(updated);
    }
    try {
      WebApp?.HapticFeedback?.impactOccurred('light');
    } catch (_) {}
  };

  // Подтверждение в стиле Telegram (WebApp.showConfirm), в обычном браузере — window.confirm.
  const confirmAction = (message: string, onConfirm: () => void) => {
    if (WebApp?.showConfirm && WebApp.platform !== 'unknown') {
      WebApp.showConfirm(message, (ok: boolean) => {
        if (ok) onConfirm();
      });
    } else if (window.confirm(message)) {
      onConfirm();
    }
  };

  const clearCurrentList = () => {
    if (mode === 'favorites') {
      const confirmMsg = t('confirmClearFavorites') || 'Вы уверены, что хотите очистить всё избранное?';
      confirmAction(confirmMsg, () => {
        try {
          favoritesManager.clearCloud(activeTab).catch(() => {});
          const key = activeTab === 'movie' ? 'favorites_movies' :
                      activeTab === 'series' ? 'favorites_series' :
                      activeTab === 'radio' ? 'favorites_radio' : 'favorites_music';
          localStorage.removeItem(key);
          if (activeTab === 'movie') setFavMovies([]);
          else if (activeTab === 'series') setFavSeries([]);
          else if (activeTab === 'radio') setFavRadio([]);
          else if (activeTab === 'music') {
            setFavMusic([]);
            audioOfflineManager.clearAudioCache().catch(() => {});
          }
        } catch (e) {
          console.error(e);
        }
      });
    } else {
      const confirmMsg = t('confirmClearHistory') || 'Вы уверены, что хотите очистить всю историю просмотров?';
      confirmAction(confirmMsg, () => {
        try {
          stop(); // Stop active radio playback
          favoritesManager.clearCloudHistory().catch(() => {});
          localStorage.removeItem('history_movies');
          localStorage.removeItem('history_series');
          localStorage.removeItem('history_radio');
          localStorage.removeItem('history_music');
          setHistoryMovies([]);
          setHistorySeries([]);
          setHistoryRadio([]);
          setHistoryMusic([]);
        } catch (e) {
          console.error(e);
        }
      });
    }
  };

  const handlePlayRadio = (station: any) => {
    const finalUrl = station.url?.startsWith('http://')
      ? `${EXPRESS_API_BASE}/proxy?url=${encodeURIComponent(station.url)}`
      : station.url;

    const rawList = mode === 'favorites' ? favRadio : historyRadio;
    const radioQueue = rawList.map((s: any) => ({
      id: s.id,
      title: s.name,
      artist: (s.group && s.group !== 'Radiopotok') ? s.group : 'Live Radio',
      url: s.url?.startsWith('http://') ? `${EXPRESS_API_BASE}/proxy?url=${encodeURIComponent(s.url)}` : s.url,
      coverUrl: s.logo,
      type: 'radio' as const
    }));

    playTrack({
      id: station.id,
      title: station.name,
      artist: (station.group && station.group !== 'Radiopotok') ? station.group : 'Live Radio',
      url: finalUrl,
      coverUrl: station.logo,
      type: 'radio'
    }, radioQueue);
  };

  const renderTmdbList = (type: 'movie' | 'series') => {
    const list = mode === 'favorites'
      ? (type === 'movie' ? favMovies : favSeries)
      : (type === 'movie' ? historyMovies : historySeries);

    if (list.length === 0) {
      return (
        <div className="text-center mt-12 flex flex-col items-center gap-4">
          <div className="opacity-50 font-bold" style={{ color: 'var(--text-color)' }}>
            {mode === 'favorites' ? (t('emptyFavorites') || 'В избранном пока ничего нет') : (t('emptyHistory') || 'История просмотров пуста')}
          </div>
          <button
            type="button"
            onClick={() => navigate('/')}
            className="px-4 py-2 rounded-xl text-xs font-bold active:scale-95 transition-transform cursor-pointer"
            style={{ backgroundColor: 'var(--button-color)', color: 'var(--button-text-color)' }}
          >
            {t('home') || 'На главную'}
          </button>
        </div>
      );
    }

    return (
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8 gap-3 sm:gap-4 w-full">
        {list.slice(0, visibleCount).map((item: any, idx) => (
          <React.Fragment key={`${item.id}-${idx}`}>
            <div
              role="button"
              tabIndex={0}
              aria-label={item.title || item.name || ''}
              onPointerDown={() => prewarmStream(item.id, item)}
              onClick={() => {
                prewarmStream(item.id, item);
                navigate(`/movie/${item.id}?type=${item.type || type}`);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  prewarmStream(item.id, item);
                  navigate(`/movie/${item.id}?type=${item.type || type}`);
                }
              }}
              className="flex flex-col gap-2 cursor-pointer group relative"
            >
              <div className="relative overflow-hidden rounded-xl shadow-lg transition-transform duration-300 group-hover:shadow-2xl aspect-[2/3] bg-[var(--hint-color)]">
                <img
                  src={item.poster}
                  alt={item.title}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-cover"
                  onError={(e) => {
                    e.currentTarget.onerror = null;
                    e.currentTarget.src = 'https://placehold.co/300x450/242f3d/ffffff?text=No+Poster';
                  }}
                />
                <button 
                  className="absolute top-2 right-2 w-7 h-7 bg-black/80 rounded-full hover:scale-110 transition-transform shadow-md text-white font-bold leading-none flex items-center justify-center text-xs z-20 active:scale-95"
                  onClick={(e) => removeItem(e, item.id, type)}
                  aria-label={mode === 'favorites' ? (t('removeFromFavorites') || 'Удалить из избранного') : (t('removeFromHistory') || 'Удалить из истории')}
                title={mode === 'favorites' ? (t('removeFromFavorites') || 'Удалить из избранного') : (t('removeFromHistory') || 'Удалить из истории')}
                >
                  ✕
                </button>
                <AvailBadge type={item.type || type} id={item.id} className="absolute top-2 left-2 z-20" />
              </div>
              <div className="mt-1">
                <h3 className="font-bold text-sm leading-tight line-clamp-1 break-words" style={{ color: 'var(--text-color)' }}>{item.title}</h3>
              </div>
            </div>
          </React.Fragment>
        ))}
      </div>
    );
  };

  const renderRadioList = () => {
    const brokenIds: string[] = (() => {
      try {
        const saved = localStorage.getItem('broken_radio_stations');
        return saved ? JSON.parse(saved) : [];
      } catch (_) { return []; }
    })();
    const rawList = mode === 'favorites' ? favRadio : historyRadio;
    const list = rawList.filter((item: any) => !brokenIds.includes(item.id));

    if (list.length === 0) {
      return (
        <div className="text-center mt-12 flex flex-col items-center gap-4">
          <div className="opacity-50 font-bold" style={{ color: 'var(--text-color)' }}>
            {mode === 'favorites' ? (t('emptyFavorites') || 'В избранном пока ничего нет') : (t('emptyHistory') || 'История просмотров пуста')}
          </div>
          <button
            type="button"
            onClick={() => navigate('/')}
            className="px-4 py-2 rounded-xl text-xs font-bold active:scale-95 transition-transform cursor-pointer"
            style={{ backgroundColor: 'var(--button-color)', color: 'var(--button-text-color)' }}
          >
            {t('home') || 'На главную'}
          </button>
        </div>
      );
    }
    
    return (
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
          {list.slice(0, visibleCount).map((item: any) => {
            const isActive = currentTrack?.id === item.id;

            return (
              <div
                key={item.id}
                role="button"
                tabIndex={0}
                aria-label={item.name || ''}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handlePlayRadio(item);
                  }
                }}
                onClick={() => handlePlayRadio(item)}
                className="p-2 rounded-xl flex flex-col items-center justify-center text-center gap-1 transition-all cursor-pointer border relative hover:scale-[0.99]"
                style={{ 
                  backgroundColor: 'var(--secondary-bg-color, rgba(100, 100, 100, 0.05))',
                  borderColor: isActive ? 'var(--button-color)' : 'var(--hint-color, rgba(150, 150, 150, 0.1))'
                }}
              >
                <button 
                  className="absolute top-1.5 right-1.5 w-5 h-5 bg-black/80 rounded-full hover:scale-110 transition-transform shadow-md text-white font-bold leading-none flex items-center justify-center text-[10px] z-20 active:scale-95"
                  onClick={(e) => removeItem(e, item.id, 'radio')}
                  aria-label={mode === 'favorites' ? (t('removeFromFavorites') || 'Удалить из избранного') : (t('removeFromHistory') || 'Удалить из истории')}
                title={mode === 'favorites' ? (t('removeFromFavorites') || 'Удалить из избранного') : (t('removeFromHistory') || 'Удалить из истории')}
                >
                  ✕
                </button>
                <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-lg bg-gray-200 dark:bg-gray-800 flex items-center justify-center overflow-hidden flex-shrink-0 shadow-sm mt-1">
                  {item.logo ? (
                    <img src={item.logo} alt={item.name} className="w-full h-full object-cover" onError={(e) => (e.currentTarget.style.display = 'none')} />
                  ) : (
                    <span className="text-2xl sm:text-3xl">📻</span>
                  )}
                </div>
                <div className="w-full flex-1 min-w-0 mt-1">
                  <div className="font-bold truncate text-[10px] sm:text-xs px-1" style={{ color: 'var(--text-color)' }}>{item.name}</div>
                </div>
                <div className="flex w-full justify-end items-center px-1 mt-auto">
                  <span style={{ color: 'var(--text-color)' }} className="text-xs p-1">{isActive ? (!isPlaying ? '⏸' : '▶️') : '›'}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  // Music tab: works for both favorites (MusicTrack shape) and history ({ id, name, group, logo, url })
  const normalizeMusicItem = (item: any) => ({
    id: String(item.id || '').replace(/^saavn_/, ''),
    title: item.title || item.name || '',
    artist: item.artist || item.group || 'Music',
    artwork: item.artworkUrl || item.logo || '',
    url: item.audioUrl || item.url || ''
  });

  const handlePlayMusic = (item: any) => {
    try {
      WebApp?.HapticFeedback?.impactOccurred('medium');
    } catch (_) {}
    const norm = normalizeMusicItem(item);

    // Если трек уже играет — переключаем паузу/плей без повторного запуска
    if (String(currentTrack?.id || '').replace(/^saavn_/, '') === norm.id) {
      togglePlayPause();
      return;
    }

    const queue = (mode === 'favorites' ? favMusic : historyMusic)
      .filter((i: any) => i.id && (i.title || i.name))
      .map(normalizeMusicItem)
      .map(t => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        url: t.url,
        coverUrl: t.artwork,
        type: 'music' as const
      }));
    playTrack({
      id: norm.id,
      title: norm.title,
      artist: norm.artist,
      url: norm.url,
      coverUrl: norm.artwork,
      type: 'music'
    }, queue);
  };

  const renderMusicList = () => {
    const rawList = mode === 'favorites' ? favMusic : historyMusic;
    const list = rawList.filter((item: any) => item.id && (item.title || item.name));

    if (list.length === 0) {
      return (
        <div className="text-center mt-12 flex flex-col items-center gap-4">
          <div className="opacity-50 font-bold" style={{ color: 'var(--text-color)' }}>
            {mode === 'favorites' ? (t('emptyFavorites') || 'В избранном пока ничего нет') : (t('emptyHistory') || 'История прослушиваний пуста')}
          </div>
          <button
            type="button"
            onClick={() => navigate('/music')}
            className="px-4 py-2 rounded-xl text-xs font-bold active:scale-95 transition-transform cursor-pointer"
            style={{ backgroundColor: 'var(--button-color)', color: 'var(--button-text-color)' }}
          >
            {t('tab_music') || 'Музыка'}
          </button>
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-2">
        {list.slice(0, visibleCount).map((item: any) => {
          const norm = normalizeMusicItem(item);
          const isActive = currentTrack?.id === norm.id && isPlaying;

          return (
            <div
              key={norm.id}
              role="button"
              tabIndex={0}
              aria-label={norm.title || ''}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handlePlayMusic(item);
                }
              }}
              onClick={() => handlePlayMusic(item)}
              className="flex items-center gap-3 p-2.5 rounded-2xl cursor-pointer active:scale-[0.99] transition-all border"
              style={{
                backgroundColor: 'var(--secondary-bg-color, rgba(120, 120, 128, 0.06))',
                borderColor: (currentTrack?.id === norm.id) ? 'var(--button-color)' : 'var(--hint-color, rgba(150, 150, 150, 0.12))',
                color: 'var(--text-color)'
              }}
            >
              <div className="relative w-12 h-12 rounded-xl overflow-hidden flex-shrink-0 shadow-sm" style={{ backgroundColor: 'var(--hint-color, rgba(120,120,128,0.2))' }}>
                {norm.artwork ? (
                  <img
                    src={norm.artwork}
                    alt={norm.title}
                    loading="lazy"
                    className="w-full h-full object-cover"
                    onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.style.display = 'none'; }}
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-xl">🎵</div>
                )}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-sm font-bold truncate">{norm.title}</h3>
                  {isTrackUnplayable(norm.id) && (
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-red-500/20 text-red-500 dark:text-red-400 font-extrabold flex-shrink-0">
                      {t('trackUnavailableBadge') || 'Недоступен'}
                    </span>
                  )}
                </div>
                <p className="text-xs truncate" style={{ opacity: 0.65 }}>{norm.artist}</p>
              </div>
              <button
                className="w-6 h-6 sm:w-7 sm:h-7 bg-black/70 rounded-full hover:scale-110 transition-transform text-white font-bold flex items-center justify-center flex-shrink-0 text-[10px] z-20 active:scale-90"
                onClick={(e) => removeItem(e, item.id, 'music', norm.url || item.audioUrl || item.url)}
                aria-label={mode === 'favorites' ? (t('removeFromFavorites') || 'Удалить из избранного') : (t('removeFromHistory') || 'Удалить из истории')}
                title={mode === 'favorites' ? (t('removeFromFavorites') || 'Удалить из избранного') : (t('removeFromHistory') || 'Удалить из истории')}
              >
                ✕
              </button>
              <span className="text-base opacity-40 flex-shrink-0">{isActive ? '⏸' : '▶'}</span>
            </div>
          );
        })}
      </div>
    );
  };

  const currentList = mode === 'favorites'
    ? (activeTab === 'movie' ? favMovies : activeTab === 'series' ? favSeries : activeTab === 'radio' ? favRadio : favMusic)
    : (activeTab === 'movie' ? historyMovies : activeTab === 'series' ? historySeries : activeTab === 'radio' ? historyRadio : historyMusic);

  const hasCurrentItems = currentList.length > 0;

  return (
    <div 
      className="px-3 sm:px-4 pb-24 h-full flex flex-col"
      style={{ paddingTop: 'calc(8rem + env(safe-area-inset-top))' }}
    >
      <Header />
      
      {/* Top Segmented Control: Favorites vs History */}
      <div className="flex bg-black/20 p-1 rounded-xl mb-4 mt-2">
        <button
          onClick={() => {
            setMode('favorites');
            try { WebApp?.HapticFeedback?.selectionChanged(); } catch (_) {}
          }}
          className="flex-1 py-2 px-3 text-xs sm:text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 active:scale-98 cursor-pointer"
          style={{
            backgroundColor: mode === 'favorites' ? 'var(--button-color)' : 'transparent',
            color: mode === 'favorites' ? 'var(--button-text-color)' : 'var(--text-color)',
            boxShadow: mode === 'favorites' ? '0 2px 8px rgba(0,0,0,0.15)' : 'none'
          }}
        >
          <span>⭐</span> {t('favorites') || 'Избранное'}
        </button>
        <button
          onClick={() => {
            setMode('history');
            try { WebApp?.HapticFeedback?.selectionChanged(); } catch (_) {}
          }}
          className="flex-1 py-2 px-3 text-xs sm:text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 active:scale-98 cursor-pointer"
          style={{
            backgroundColor: mode === 'history' ? 'var(--button-color)' : 'transparent',
            color: mode === 'history' ? 'var(--button-text-color)' : 'var(--text-color)',
            boxShadow: mode === 'history' ? '0 2px 8px rgba(0,0,0,0.15)' : 'none'
          }}
        >
          <span>🕒</span> {t('history') || 'История'}
        </button>
      </div>

      <div className="flex justify-between items-center mb-3 px-1">
        <h2 className="text-lg sm:text-xl font-extrabold tracking-tight" style={{ color: 'var(--text-color)' }}>
          {mode === 'favorites' ? (t('myFavorites') || 'Моё избранное') : (t('history') || 'История просмотров')}
        </h2>
        {hasCurrentItems && (
          <button 
            onClick={clearCurrentList}
            className="text-xs font-bold px-3 py-1.5 rounded-lg transition-all active:scale-95 border"
            style={{ 
              backgroundColor: 'rgba(239, 68, 68, 0.1)', 
              color: 'rgb(248, 113, 113)',
              borderColor: 'rgba(239, 68, 68, 0.2)' 
            }}
          >
            {mode === 'favorites' ? (t('clearFavorites') || 'Очистить избранное') : (t('clearHistory') || 'Очистить историю')}
          </button>
        )}
      </div>

      <div className="flex gap-2 mb-6 bg-black/20 p-1 rounded-xl overflow-x-auto hide-scrollbar">
        {[
          { id: 'movie', label: t('movies') },
          { id: 'series', label: t('series') },
          { id: 'radio', label: t('tab_radio') || 'Радио' },
          { id: 'music', label: t('tab_music') || 'Музыка' }
        ].map(tab => (
          <button 
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className="px-3 py-2 flex-1 text-sm font-bold rounded-lg transition-colors whitespace-nowrap flex-shrink-0"
            style={{ 
              backgroundColor: activeTab === tab.id ? 'var(--button-color)' : 'transparent',
              color: activeTab === tab.id ? 'var(--button-text-color)' : 'var(--text-color)'
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-hide">
        {activeTab === 'movie' && renderTmdbList('movie')}
        {activeTab === 'series' && renderTmdbList('series')}
        {activeTab === 'radio' && renderRadioList()}
        {activeTab === 'music' && renderMusicList()}
        {currentList.length > visibleCount && (
          <div className="flex justify-center py-6">
            <button
              type="button"
              onClick={() => setVisibleCount((count) => count + 60)}
              className="px-5 py-2.5 rounded-xl text-sm font-bold transition-all active:scale-95 cursor-pointer border"
              style={{
                backgroundColor: 'var(--hint-color)',
                color: 'var(--text-color)',
                borderColor: 'rgba(255,255,255,0.12)',
              }}
            >
              {t('showMore') || 'Показать ещё'} ({Math.min(visibleCount, currentList.length)} / {currentList.length})
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
