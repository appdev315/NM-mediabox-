import { useState, useEffect } from 'react';
import { 
  TV_CHANNELS, 
  getChannelScheduleState,
  getItemTitle,
  getChannelName,
  getChannelGenre
} from '../utils/tvSchedule';
import { getTmdbImageUrl, isDataSaverMode } from '../hooks/useApi';
import { useLanguage } from '../context/LanguageContext';
import { useTvPlayer } from '../context/TvPlayerContext';
import { prewarmStream } from '../utils/streamPreloader';

export function MediaBoxTv() {
  const { t, language } = useLanguage();
  const { openTv } = useTvPlayer();
  const [activeCategory, setActiveCategory] = useState<'movies' | 'series'>('movies');

  // Периодическое обновление информации об эфире в карточках каталога (раз в 15 секунд)
  // В скрытой вкладке не перерендериваем сетку: на слабых устройствах это лишняя
  // работа главного потока + батарея. По возвращении visibility-эффект ниже тикает сразу.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      setTick(t => t + 1);
    }, 15000);
    const onVisible = () => { if (!document.hidden) setTick(t => t + 1); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const filteredChannels = TV_CHANNELS.filter(ch => ch.category === activeCategory);

  // Smart Slice предпрогрев: для первых 6 каналов в активной категории
  // фоново подгружаем дескрипторы потоков с шагом 250 мс, чтобы при клике на канал
  // плеер открывался мгновенно из локального кеша без сетевых задержек.
  // На saveData / 2g прогрев отключаем: 6 лишних запросов конкурируют за канал с самой страницей.
  useEffect(() => {
    if (isDataSaverMode()) return;
    const topChannels = filteredChannels.slice(0, 6);
    const timers: any[] = [];

    topChannels.forEach((ch, idx) => {
      const timer = setTimeout(() => {
        try {
          const state = getChannelScheduleState(ch, language);
          const item = state.currentItem;
          prewarmStream(item.id, {
            title: item.title,
            original_title: item.origin_title,
            year: item.year,
            type: item.type === 'tv' ? 'tv' : 'movie'
          }, language);
        } catch (_) {}
      }, idx * 250);
      timers.push(timer);
    });

    return () => {
      timers.forEach(clearTimeout);
    };
  }, [activeCategory, language]);

  return (
    <div 
      className="min-h-screen px-3 sm:px-4 pb-24 text-white"
      style={{ paddingTop: 'calc(1rem + env(safe-area-inset-top))' }}
    >
      {/* 1. Заголовок раздела */}
      <div className="mb-4">
        <div className="flex items-center gap-2 mb-1">
          <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white">
            {t('tv')}
          </h1>
          <span className="bg-red-600 text-white text-[10px] font-black uppercase px-2 py-0.5 rounded-full shadow-sm tracking-wider">
            {t('tvLive')} 24/7
          </span>
        </div>
        <p className="text-xs text-white/60">
          {t('tvSubtitle')}
        </p>
      </div>

      {/* 2. Переключатель категорий: Фильмы / Сериалы */}
      <div className="flex items-center gap-2 mb-5 p-1 bg-white/5 rounded-2xl border border-white/10 max-w-md">
        <button
          type="button"
          onClick={() => setActiveCategory('movies')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center ${
            activeCategory === 'movies'
              ? 'bg-gradient-to-r from-red-600 to-rose-600 text-white shadow-lg'
              : 'text-white/60 hover:text-white hover:bg-white/5'
          }`}
        >
          <span>{t('tab_movies') || t('movies')}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveCategory('series')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center ${
            activeCategory === 'series'
              ? 'bg-gradient-to-r from-indigo-600 to-blue-600 text-white shadow-lg'
              : 'text-white/60 hover:text-white hover:bg-white/5'
          }`}
        >
          <span>{t('tab_series') || t('series')}</span>
        </button>
      </div>

      {/* 3. Сетка каналов выбранной категории */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
        {filteredChannels.map(channel => {
          const state = getChannelScheduleState(channel, language);
          const { currentItem, nextItem, formattedNextTime, progressPercent, formattedTimeRemaining } = state;
          const isSeries = currentItem.type === 'tv';

          return (
            <div
              key={channel.id}
              role="button"
              tabIndex={0}
              aria-label={getChannelName(channel, language)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openTv(channel);
                }
              }}
              onClick={() => openTv(channel)}
              className="group relative rounded-2xl bg-[#17212b]/80 border border-white/10 hover:border-white/20 p-3.5 flex flex-col gap-3 shadow-xl transition-all active:scale-[0.99] cursor-pointer overflow-hidden backdrop-blur-sm"
            >
              {/* Верхняя шапка канала с жанром и цветным индикатором */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <div className={`w-1.5 h-6 rounded-full bg-gradient-to-b ${channel.color} shadow-sm shrink-0`} />
                  <div>
                    <h3 className="font-bold text-sm text-white group-hover:text-amber-400 transition-colors leading-tight">
                      {getChannelName(channel, language)}
                    </h3>
                    <span className="text-[10px] text-white/50 font-medium">
                      {getChannelGenre(channel, language)}
                    </span>
                  </div>
                </div>

                {/* Индикатор прямого эфира */}
                <span className="flex items-center gap-1 text-[10px] font-black tracking-wider text-red-500 bg-red-500/10 px-2 py-0.5 rounded-md border border-red-500/20">
                  <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                  {t('tvLive')}
                </span>
              </div>

              {/* Тело карточки: постер, текущий фильм/серия и таймлайн */}
              <div className="flex gap-3">
                <div className="relative w-16 h-24 rounded-xl overflow-hidden bg-white/5 shrink-0 shadow border border-white/5">
                  <img
                    src={getTmdbImageUrl(currentItem.posterPath, 'w154')}
                    alt={getItemTitle(currentItem, language)}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                    loading="lazy"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent flex items-end p-1">
                    <span className="text-[9px] font-mono font-bold text-white/90">
                      {currentItem.year}
                    </span>
                  </div>
                </div>

                <div className="flex-1 min-w-0 flex flex-col justify-between py-0.5">
                  <div>
                    <span className="text-[10px] font-bold text-amber-400 uppercase tracking-wider block">
                      {t('tvNowOnAir')}
                    </span>
                    <h4 className="font-bold text-xs text-white truncate group-hover:text-amber-300 transition-colors mt-0.5">
                      {getItemTitle(currentItem, language)}
                    </h4>
                    {isSeries && currentItem.season && (
                      <p className="text-[11px] text-indigo-300 font-medium truncate">
                        S{currentItem.season} E{currentItem.episode}
                      </p>
                    )}
                    <p className="text-[10px] text-white/50 truncate mt-0.5">
                      {formattedTimeRemaining}
                    </p>
                  </div>

                  {/* Мини-прогресс эфира текущего тайтла */}
                  <div className="space-y-1">
                    <div className="w-full h-1 bg-white/10 rounded-full overflow-hidden">
                      <div 
                        className="h-full bg-red-500 rounded-full"
                        style={{ width: `${progressPercent}%` }}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Нижняя строчка: следующая передача */}
              <div className="pt-2 border-t border-white/5 flex items-center justify-between text-[11px]">
                <div className="flex items-center gap-1.5 truncate text-white/70">
                  <span className="text-[10px] font-bold uppercase text-white/40">{t('tvNext')}</span>
                  <span className="font-medium text-white/90 truncate">
                    {getItemTitle(nextItem, language)} {nextItem.episode ? `(S${nextItem.season}E${nextItem.episode})` : ''}
                  </span>
                </div>
                <span className="text-[10px] font-mono text-amber-400/80 shrink-0 ml-2">
                  {t('tvAt')} {formattedNextTime}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
export default MediaBoxTv;
