import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { useNavigate } from 'react-router-dom';
import { WebApp } from '../telegram';
import { Player, findLowestQuality, sortQualities } from './Player';
import { CF_API_BASE, getTmdbImageUrl, isDataSaverMode } from '../hooks/useApi';
import { clientCache } from '../utils/clientCache';
import { fetchWithRetry } from '../utils/fetchWithRetry';
import { useLanguage } from '../context/LanguageContext';
import { prewarmStream, inFlightStreamMap } from '../utils/streamPreloader';
import { 
  type TvChannel, 
  type ChannelScheduleState, 
  getChannelScheduleState, 
  getChannelUpcomingSchedule,
  getItemTitle,
  getChannelName,
  TV_CHANNELS
} from '../utils/tvSchedule';

// Фолбэк AbortSignal для старых WebView / iOS Safari
function timeoutSignal(ms: number): AbortSignal {
  const anyAbortSignal = AbortSignal as any;
  if (typeof anyAbortSignal?.timeout === 'function') {
    return anyAbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

interface MediaBoxTvPlayerProps {
  channel: TvChannel;
  isMinimized?: boolean;
  onMinimize?: () => void;
  onExpand?: () => void;
  onClose: () => void;
  onSelectChannel: (channel: TvChannel) => void;
}

export function MediaBoxTvPlayer({ 
  channel, 
  isMinimized = false,
  onMinimize,
  onExpand,
  onClose, 
  onSelectChannel
}: MediaBoxTvPlayerProps) {
  const { t, language } = useLanguage();
  const navigate = useNavigate();

  // Каналы той же категории (ТВ-программа и переключение при недоступном потоке)
  const siblingChannels = useMemo(
    () => TV_CHANNELS.filter(ch => ch.category === channel.category),
    [channel.category]
  );

  // Вычисление моментального состояния эфира канала
  const [scheduleState, setScheduleState] = useState<ChannelScheduleState>(() => 
    getChannelScheduleState(channel)
  );
  // Актуальная ссылка на состояние эфира для безопасного доступа внутри таймеров и обработчиков событий
  const scheduleStateRef = useRef(scheduleState);
  // Метка времени последнего тика состояния сетки: elapsedSec замерзает, когда OSD спит
  // (минуточный таймер сетки остановлен ради CPU sleep mode), но watchdog'и обязаны
  // вычислять «живую» эфирную точку с учётом прошедшего без тика времени.
  // Инициализация 0 и ленивое Date.now() в getLiveGridSec: Date.now() вне рендера.
  const lastScheduleTickRef = useRef<number>(0);
  useEffect(() => {
    scheduleStateRef.current = scheduleState;
    lastScheduleTickRef.current = Date.now();
  }, [scheduleState]);

  // Сессионный сдвиг сетки (секунды): фактическая длительность стрима донора часто
  // НЕ равна каталожной durationSec слота (у сериалов систематически короче), поэтому
  // донор завершается раньше конца слота и шлёт 'ended'. Раньше ручной advance ломался
  // о wall-clock эффекты ниже: они возвращали состояние к настенному расписанию, и эфир
  // дёргался назад на предыдущий тайтл. Теперь advance только сдвигает сетку вперёд
  // на остаток слота, а ВСЕ чтения расписания в компоненте идут через
  // getEffectiveSchedule() — ручное и wall-clock состояния совпадают по построению.
  const gridOffsetRef = useRef(0);
  const getEffectiveSchedule = useCallback(
    () => getChannelScheduleState(channel, undefined, Math.floor(Date.now() / 1000) + gridOffsetRef.current),
    [channel]
  );

  // Немедленный сброс и синхронизация состояния эфира при смене канала
  const prevChannelIdRef = useRef(channel.id);
  useEffect(() => {
    if (prevChannelIdRef.current !== channel.id) {
      prevChannelIdRef.current = channel.id;
      gridOffsetRef.current = 0;
      setScheduleState(getEffectiveSchedule());
      setStreamError(false);
      setIsLoadingStream(true);
      setIframeUrl(null);
    }
  }, [channel.id, getEffectiveSchedule]);

  // «Живая» эфирная точка сетки: elapsedSec замерзает, когда OSD спит и минуточный таймер
  // сетки не работает. Для watchdog'ов (anti-seek, live sync) это давало устаревший таймкод —
  // «возврат эфира» уходил на точку, на которой сетка стояла в момент засыпания OSD.
  // Формула O(1): elapsedSec + секунды с последнего коммита состояния, кап на длительность тайтла.
  const getLiveGridSec = useCallback(() => {
    const state = scheduleStateRef.current;
    const lastTick = lastScheduleTickRef.current || (lastScheduleTickRef.current = Date.now());
    const durationSec = state?.currentItem?.durationSec || 7200;
    const advanced = Math.max(0, Math.floor((Date.now() - lastTick) / 1000));
    return Math.min(durationSec, Math.max(0, (state?.elapsedSec || 0) + advanced));
  }, []);

  // Ссылка на контейнер плеера для перехвата событий колесика мыши
  const videoBoxRef = useRef<HTMLDivElement>(null);
  // Direct ref на iframe донора (проброшен через Player): все postMessage-команды
  // и проверка e.source идут по нему, без document.querySelector по глобальному id
  // (id дублировался с обычным Player на странице фильма).
  const donorIframeRef = useRef<HTMLIFrameElement | null>(null);

  const [iframeUrl, setIframeUrl] = useState<string | null>(null);
  const [isLoadingStream, setIsLoadingStream] = useState(true);
  const [streamError, setStreamError] = useState(false);
  // Состояние активного воспроизведения прямого эфира
  const [isLivePlaying, setIsLivePlaying] = useState(false);
  // Ref-зеркало isLivePlaying для безопасного чтения внутри message-listener watchdog'а
  // (не пересоздаём слушатель при каждом изменении статуса воспроизведения)
  const isLivePlayingRef = useRef(false);
  useEffect(() => { isLivePlayingRef.current = isLivePlaying; }, [isLivePlaying]);

  // Списки опций и текущие параметры потока из донорского плеера Liftw (player-venom)
  const [soundList, setSoundList] = useState<string[]>([]);
  const [currentSound, setCurrentSound] = useState<string>('');
  const [qualityList, setQualityList] = useState<string[]>([]);
  const [currentQuality, setCurrentQuality] = useState<string>('');
  const [ccList, setCcList] = useState<string[]>([]);
  const [currentCc, setCurrentCc] = useState<string>('');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [activeSettingsTab, setActiveSettingsTab] = useState<'sound' | 'quality' | 'cc'>('sound');

  // Реальная длительность потока в секундах из манифеста донора (для предотвращения SEEK_PAST_EOF)
  const actualDurationRef = useRef<number | null>(null);
  // Флаг установки минимального начального качества при старте стрима
  const hasSetInitialQualityRef = useRef(false);
  // Счётчик попыток перехода на следующий тайтл при 404 (до 2 подряд)
  const fallbackAttemptsRef = useRef(0);
  // Метка времени последней синхронизации эфира (защита от частых сиков)
  const lastLiveSyncSeekRef = useRef<number>(Date.now());
  // Счётчик ресинков watchdog в рамках текущего тайтла: анти-луп против донора,
  // который повторно игнорирует time-параметры при рестарте (максимум 1 перезагрузка:
  // вторая с тем же результатом лишь дёргает картинку, не приближая к эфирной точке)
  const resyncAttemptsRef = useRef(0);
  // Признак «донор не применяет стартовую позицию вообще» (Safari native HLS):
  // после перезагрузки позиция всё ещё у нуля при большой живой точке.
  // Дальнейшие перезагрузки в этом тайтле запрещены — эфир идёт с нуля без сбросов.
  const seekIneffectiveRef = useRef(false);
  // Актуальный эфирный таймкод слота: читается в handleTriggerPlay для
  // ручного seek-рукопожатия при запуске эфира по тапу
  const broadcastTimecodeRef = useRef(0);
  // Страховка «первый play с нуля»: флаг страховочного seek (однократно на слот)
  const initialSeekConfirmedRef = useRef(false);
  // Метка времени фактического старта воспроизведения (окно страховочного seek 0..4 c)
  const livePlayStartAtRef = useRef(0);

  // Блокировка отката дорожки донором Liftw: после ручного выбора пользователем
  // игнорируем любые попытки донора сбросить дорожку на дефолтный русский дубляж
  const userSoundLockUntilRef = useRef<number>(0);
  const userSelectedSoundRef = useRef<string | null>(null);

  // Блокировка отката качества видео: предотвращает прыжки дорожек при ABR-адаптации донора
  const userQualityLockUntilRef = useRef<number>(0);
  const userSelectedQualityRef = useRef<string | null>(null);

  // Отправка команды изменения настроек в iframe донора Liftw через postMessage API
  const sendDonorSetting = useCallback((key: 'sound' | 'quality' | 'cc', value: string) => {
    try {
      const ifr = donorIframeRef.current;
      if (ifr && ifr.contentWindow) {
        ifr.contentWindow.postMessage({ req: 'setting set', key, value }, '*');
      }
    } catch (_) {}
  }, []);

  // Надежный выбор аудиодорожки с защитой от .once(AUDIO_TRACK_SWITCHED) сброса донора
  const selectSoundTrack = useCallback((item: string) => {
    userSoundLockUntilRef.current = Date.now() + 4000;
    userSelectedSoundRef.current = item;
    setCurrentSound(item);
    try {
      localStorage.setItem('mediabox_pref_sound', item);
    } catch (_) {}

    sendDonorSetting('sound', item);
    // Double-tap handshake: повторная отправка для фиксации после отработки внутреннего сброса донора
    setTimeout(() => {
      sendDonorSetting('sound', item);
    }, 350);
    setTimeout(() => {
      sendDonorSetting('sound', item);
    }, 850);
  }, [sendDonorSetting]);

  // Надежный выбор качества видео с защитой от отката HLS-плеером донора
  const selectQualityTrack = useCallback((item: string) => {
    userQualityLockUntilRef.current = Date.now() + 4000;
    userSelectedQualityRef.current = item;
    setCurrentQuality(item);
    try {
      localStorage.setItem('mediabox_pref_quality', item);
    } catch (_) {}

    sendDonorSetting('quality', item);
    // Double-tap handshake: повторная отправка для фиксации после перезапуска HLS-пайплайна
    setTimeout(() => {
      sendDonorSetting('quality', item);
    }, 350);
    setTimeout(() => {
      sendDonorSetting('quality', item);
    }, 850);
  }, [sendDonorSetting]);

  // Запрос текущих списков настроек и активных значений из плеера Liftw
  const queryDonorSettings = useCallback(() => {
    try {
      const ifr = donorIframeRef.current;
      if (ifr && ifr.contentWindow) {
        ['sound', 'quality', 'cc'].forEach((key) => {
          ifr.contentWindow!.postMessage({ req: 'setting ls', key }, '*');
          ifr.contentWindow!.postMessage({ req: 'setting get', key }, '*');
        });
      }
    } catch (_) {}
  }, []);

  // Сброс статуса воспроизведения и настроек при смене канала, тайтла или эпизода эфира
  const prevItemSignatureRef = useRef(`${channel.id}_${scheduleState.currentItem.id}_${scheduleState.currentItem.season || ''}_${scheduleState.currentItem.episode || ''}`);
  useEffect(() => {
    const signature = `${channel.id}_${scheduleState.currentItem.id}_${scheduleState.currentItem.season || ''}_${scheduleState.currentItem.episode || ''}`;
    if (prevItemSignatureRef.current === signature) return;
    prevItemSignatureRef.current = signature;

    isLivePlayingRef.current = false;
    livePlayStartAtRef.current = 0;
    initialSeekConfirmedRef.current = false;
    setIsLivePlaying(false);
    setIsSettingsOpen(false);
    setSoundList([]);
    setCurrentSound('');
    setQualityList([]);
    setCurrentQuality('');
    setCcList([]);
    setCurrentCc('');
    hasSetInitialQualityRef.current = false;
    userQualityLockUntilRef.current = 0;
    userSelectedQualityRef.current = null;
    actualDurationRef.current = null;
    lastLiveSyncSeekRef.current = Date.now();
    // Новый тайтл — новая квота ресинков watchdog
    resyncAttemptsRef.current = 0;
    seekIneffectiveRef.current = false;
    setIframeUrl(null);
  }, [channel.id, scheduleState.currentItem.id, scheduleState.currentItem.season, scheduleState.currentItem.episode]);

  // Гарантированный список качеств (устранение вечного лоадера при задержке ответа от донора)
  const effectiveQualityList = useMemo(() => {
    if (qualityList.length > 0) return qualityList;
    return ['1080p', '720p', '480p', '360p', 'auto'];
  }, [qualityList]);

  // При открытии меню настроек (шестеренки) или смене вкладки повторно опрашиваем доступные дорожки
  useEffect(() => {
    if (isSettingsOpen) {
      queryDonorSettings();
      const t1 = setTimeout(queryDonorSettings, 400);
      const t2 = setTimeout(queryDonorSettings, 1200);
      return () => {
        clearTimeout(t1);
        clearTimeout(t2);
      };
    }
  }, [isSettingsOpen, activeSettingsTab, queryDonorSettings]);

  // Опрос доступных дорожек при готовности плеера.
  // ВАЖНО: шилд отныне активен С МОНТАЖА и не активируется по таймеру —
  // premature-армирование на 2.5с перекрывало пользователю кнопку Play донора на мобильном.
  const handlePlayerReady = useCallback(() => {
    queryDonorSettings();
  }, [queryDonorSettings]);

  // Напоминание о возможности переключения дорожки звука в плеере (на 7 секунд)
  const [showAudioBadge, setShowAudioBadge] = useState(true);

  useEffect(() => {
    setShowAudioBadge(true);
    const timer = setTimeout(() => {
      setShowAudioBadge(false);
    }, 7000);
    return () => clearTimeout(timer);
  }, [channel.id, scheduleState.currentItem.id, scheduleState.currentItem.episode]);

  // Состояние видимости OSD: полностью скрывается при отсутствии активности
  const [isControlsVisible, setIsControlsVisible] = useState(true);
  const hideControlsTimerRef = useRef<any>(null);

  // Состояние полноэкранного режима плеера (декларативный React Web Fullscreen)
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Переключение полноэкранного режима: фирменный фуллскрин Telegram или нативный браузерный.
  // Двойной вызов (WebApp + documentElement параллельно) устранён — второе API конфликтует с первым.
  const toggleFullscreen = useCallback(async () => {
    try {
      const nextState = !isFullscreen;
      setIsFullscreen(nextState);

      if (nextState) {
        if (WebApp && typeof WebApp.requestFullscreen === 'function') {
          try { WebApp.requestFullscreen(); } catch (_) {}
        } else {
          // Нативный вызов для обычных браузеров (десктоп / PWA)
          const root = document.documentElement;
          if (root.requestFullscreen) {
            await root.requestFullscreen();
          } else if ((root as any).webkitRequestFullscreen) {
            await (root as any).webkitRequestFullscreen();
          }
        }
      } else {
        if (WebApp && typeof WebApp.exitFullscreen === 'function') {
          try { WebApp.exitFullscreen(); } catch (_) {}
        } else if (document.fullscreenElement || (document as any).webkitFullscreenElement) {
          if (document.exitFullscreen) {
            await document.exitFullscreen();
          } else if ((document as any).webkitExitFullscreen) {
            await (document as any).webkitExitFullscreen();
          }
        }
      }
    } catch (err) {
      console.warn('[MediaBoxTv] Ошибка переключения полноэкранного режима:', err);
    }
  }, [isFullscreen]);

  // Слушатель выхода из полноэкранного режима (Esc на десктопе + событие Telegram fullscreenChanged)
  useEffect(() => {
    const handleFullscreenChange = () => {
      const isNativeFs = Boolean(document.fullscreenElement || (document as any).webkitFullscreenElement);
      if (!isNativeFs && isFullscreen) {
        setIsFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);

    // Telegram WebApp не триггерит document fullscreenchange — синхронизируемся по фирменному событию
    const handleTgFullscreen = () => {
      try { setIsFullscreen(Boolean((WebApp as any).isFullscreen)); } catch (_) {}
    };
    try {
      if (WebApp && typeof (WebApp as any).onEvent === 'function') {
        (WebApp as any).onEvent('fullscreenChanged', handleTgFullscreen);
      }
    } catch (_) {}

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      try {
        if (WebApp && typeof (WebApp as any).offEvent === 'function') {
          (WebApp as any).offEvent('fullscreenChanged', handleTgFullscreen);
        }
      } catch (_) {}
    };
  }, [isFullscreen]);

  // Сброс таймера автоскрытия OSD при любом взаимодействии пользователя
  const triggerUserActivity = useCallback(() => {
    setIsControlsVisible(true);
    if (hideControlsTimerRef.current) {
      clearTimeout(hideControlsTimerRef.current);
    }
    hideControlsTimerRef.current = setTimeout(() => {
      // Скрываем все элементы управления через 3.5 секунды неактивности
      setIsControlsVisible(false);
    }, 3500);
  }, []);

  // Первоначальный запуск таймера автоскрытия
  useEffect(() => {
    triggerUserActivity();
    return () => {
      if (hideControlsTimerRef.current) clearTimeout(hideControlsTimerRef.current);
    };
  }, [triggerUserActivity]);

  // Тап по активному шилду: пробуждаем OSD-элементы интерфейса
  const handleShieldTap = useCallback(() => {
    triggerUserActivity();
  }, [triggerUserActivity]);

  // Ручной запуск прямого эфира по тапу на плашку (снятие автоплей-блока браузера).
  // ВАЖНО: вместе с play отправляем seek к эфирной точке — донор может игнорировать
  // URL-параметры time/t до полной внутренней инициализации, и тогда play стартует с 0:00.
  // Пакет seek→adFree→play повторяется burst-ом 0/350/850 мс, покрывая «не готового» донора.
  const handleTriggerPlay = useCallback(() => {
    const sendSeekPlay = () => {
      try {
        const ifr = donorIframeRef.current;
        if (ifr && ifr.contentWindow) {
          const tc = Math.floor(broadcastTimecodeRef.current || 0);
          if (tc > 5) {
            ifr.contentWindow.postMessage({ event: 'seek', time: tc }, '*');
            ifr.contentWindow.postMessage({ api: 'seek', set: tc }, '*');
            ifr.contentWindow.postMessage({ command: 'seek', time: tc }, '*');
          }
          ifr.contentWindow.postMessage({ event: 'adFree', free: true }, '*');
          ifr.contentWindow.postMessage({ event: 'play' }, '*');
          ifr.contentWindow.postMessage({ api: 'play' }, '*');
          ifr.contentWindow.postMessage({ command: 'play' }, '*');
        }
      } catch (_) {}
    };
    sendSeekPlay();
    setTimeout(sendSeekPlay, 350);
    setTimeout(sendSeekPlay, 850);
    triggerUserActivity();
  }, [triggerUserActivity]);

  // Реакция OSD на фактический старт эфира: один раз показываем панель
  useEffect(() => {
    if (isLivePlaying) {
      // Фиксируем момент фактического старта эфира: в первые ~4 секунды
      // действует окно страховочного seek «первый play с нуля»
      if (!livePlayStartAtRef.current) {
        livePlayStartAtRef.current = Date.now();
      }
      triggerUserActivity();
    }
  }, [isLivePlaying, triggerUserActivity]);

  // 0. ПРЕДОТВРАЩЕНИЕ ДУБЛИРОВАНИЯ ПЛАШКИ ГРОМКОСТИ:
  // Блокируем захват колесика мыши и стрелок громкости донорским iframe (player-venom),
  // чтобы не вызывать всплывающий слайдер громкости плеера поверх нативной системной громкости.
  useEffect(() => {
    const el = videoBoxRef.current;
    if (!el) return;

    const blockWheel = (e: WheelEvent) => {
      // Разрешаем свободную прокрутку колесом мыши внутри меню настроек (дорожки, качество, субтитры)
      if ((e.target as HTMLElement)?.closest?.('[data-settings-menu]')) {
        return;
      }
      // Изолируем колесо мыши от донорского iframe с отменой стандартного действия
      e.preventDefault();
      e.stopPropagation();
    };

    const blockKeyArrows = (e: KeyboardEvent) => {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        // Перехватываем стрелки громкости в capture-фазе, защищая от наслоения плашек
        e.stopPropagation();
      }
    };

    el.addEventListener('wheel', blockWheel, { passive: false });
    window.addEventListener('keydown', blockKeyArrows, { capture: true });

    return () => {
      el.removeEventListener('wheel', blockWheel);
      window.removeEventListener('keydown', blockKeyArrows, { capture: true });
    };
  }, []);

  // 1. НАВИГАЦИЯ НАЗАД ВНЕ БРАУЗЕРА (Telegram WebApp, Android Capacitor, History Popstate)
  useEffect(() => {
    // А. Telegram WebApp BackButton в нативной шапке мессенджера
    try {
      if (WebApp && WebApp.BackButton) {
        WebApp.BackButton.show();
        WebApp.BackButton.onClick(onClose);
      }
    } catch (_) {}

    // Б. Аппаратная кнопка и свайп «Назад» на Android (Capacitor)
    let backListenerHandle: any = null;
    try {
      CapacitorApp.addListener('backButton', () => {
        onClose();
      }).then(handle => {
        backListenerHandle = handle;
      });
    } catch (_) {}

    // В. Нативный свайп iOS/Android и кнопка браузера через popstate
    try {
      window.history.pushState({ modal: 'tv-player' }, '');
    } catch (_) {}

    const handlePopState = () => {
      onClose();
    };
    window.addEventListener('popstate', handlePopState);

    return () => {
      try {
        if (WebApp && WebApp.BackButton) {
          WebApp.BackButton.offClick(onClose);
          WebApp.BackButton.hide();
        }
      } catch (_) {}

      if (backListenerHandle && typeof backListenerHandle.remove === 'function') {
        backListenerHandle.remove();
      }

      window.removeEventListener('popstate', handlePopState);
    };
  }, [onClose]);

  // Бесшовный переход к следующему тайтлу эфира при досрочном окончании стрима или 404.
  // Не конструируем состояние вручную: сдвигаем сетку на остаток текущего слота,
  // следующему тайтлу достаётся эфирная точка ~0 в сдвинутой сетке, а все wall-clock
  // эффекты читают ту же сетку через getEffectiveSchedule — отката назад не происходит.
  const advanceToNextItem = useCallback(() => {
    const fresh = getEffectiveSchedule();
    const state = scheduleStateRef.current;
    if (fresh.currentItem.id !== state.currentItem.id || fresh.slotIndex !== state.slotIndex) {
      // Сетка уже уехала вперёд (естественная граница слота или повторный вызов):
      // просто принимаем актуальное состояние, сдвиг не нужен.
      setScheduleState(fresh);
    } else {
      gridOffsetRef.current += Math.max(0, fresh.remainingSec);
      lastScheduleTickRef.current = Date.now();
      setScheduleState(getEffectiveSchedule());
    }
    actualDurationRef.current = null;
    resyncAttemptsRef.current = 0;
    seekIneffectiveRef.current = false;
    initialSeekConfirmedRef.current = false;
    livePlayStartAtRef.current = 0;
  }, [getEffectiveSchedule]);

  // 2. ЗАЩИТА ОТ ПАУЗЫ И ПЕРЕМОТКИ (Anti-Pause & Anti-Seek Watchdog):
  useEffect(() => {
    const handleTvMessage = (e: MessageEvent) => {
      try {
        // Принимаем события только от нашего донорского iframe:
        // посторонние фреймы (реклама и т.п.) не должны управлять эфиром
        const donorFrame = donorIframeRef.current;
        if (!donorFrame || !donorFrame.contentWindow || e.source !== donorFrame.contentWindow) return;

        let data: any = e.data;
        if (typeof data === 'string') {
          try {
            data = JSON.parse(data);
          } catch (_) {
            data = { event: data, type: data };
          }
        }
        if (!data || typeof data !== 'object') return;

        // Динамический захват фактической длительности потока от донорского плеера
        const rawDuration = data.duration ?? data.durationSec;
        if (typeof rawDuration === 'number' && rawDuration >= 300) {
          actualDurationRef.current = Math.floor(rawDuration);
        }

        // Фиксация естественного завершения потока донором: бесшовный переход на следующий слот сетки
        if (data.event === 'ended' || data.type === 'ended' || data.status === 'ended') {
          const fresh = getEffectiveSchedule();
          if (
            fresh.currentItem.id === scheduleStateRef.current.currentItem.id && 
            fresh.slotIndex === scheduleStateRef.current.slotIndex && 
            scheduleStateRef.current.nextItem
          ) {
            // Фактический видеопоток завершился раньше окончания слота сетки (титры/ранний EOF).
            // Мгновенно переключаем трансляцию на следующий тайтл сетки вещания:
            advanceToNextItem();
          } else {
            setScheduleState(fresh);
          }
          return;
        }

        // Фиксация старта прямого эфира: донор начал фактическое воспроизведение потока
        const currentTimePos = data.time ?? data.currentTime;
        if (
          data.event === 'startWatching' || 
          data.event === 'playing' ||
          data.type === 'playing' ||
          data.status === 'playing' ||
          data.event === 'viewProgress' ||
          (data.event === 'timeupdate' && typeof currentTimePos === 'number' && currentTimePos > 0)
        ) {
          isLivePlayingRef.current = true;
          if (!livePlayStartAtRef.current) {
            livePlayStartAtRef.current = Date.now();
          }
          setIsLivePlaying(true);
        }

        // Запрос настроек при готовности плеера
        if (data.event === 'playerReady' || data.event === 'startWatching') {
          queryDonorSettings();
        }

        // Обработка списков настроек от плеера Liftw ('setting ls')
        if (data.event === 'setting ls') {
          if (data.key === 'sound' && Array.isArray(data.ls)) {
            setSoundList(data.ls);
            // Автоматическое восстановление сохраненной аудиодорожки (например, любимый перевод)
            try {
              const prefSound = localStorage.getItem('mediabox_pref_sound');
              if (prefSound && data.ls.includes(prefSound)) {
                sendDonorSetting('sound', prefSound);
              }
            } catch (_) {}
          } else if (data.key === 'quality' && Array.isArray(data.ls)) {
            const sortedQualities = sortQualities(data.ls);
            setQualityList(prev => (prev.length === sortedQualities.length && prev.every((v, i) => v === sortedQualities[i])) ? prev : sortedQualities);

            // Проверяем сохраненное предпочтение пользователя
            let targetQuality: string | null = null;
            try {
              const prefQuality = localStorage.getItem('mediabox_pref_quality');
              if (prefQuality && sortedQualities.includes(prefQuality)) {
                targetQuality = prefQuality;
              }
            } catch (_) {}

            // Если начальное качество еще не выбрано: используем предпочтение пользователя либо минимальное для стабильного старта
            if (!hasSetInitialQualityRef.current && sortedQualities.length > 0) {
              hasSetInitialQualityRef.current = true;
              const chosen = targetQuality || findLowestQuality(sortedQualities);
              if (chosen) {
                sendDonorSetting('quality', chosen);
                setCurrentQuality(chosen);
              }
            }
          } else if (data.key === 'cc' && Array.isArray(data.ls)) {
            setCcList(data.ls);
          }
        }

        // Обработка активных выбранных значений из донора Liftw ('setting')
        if (data.event === 'setting') {
          if (data.key === 'sound' && typeof data.value === 'string') {
            // Если пользователь недавно выбрал дорожку вручную, блокируем откат на дефолтный русский дубляж
            if (Date.now() < userSoundLockUntilRef.current) {
              if (userSelectedSoundRef.current && data.value !== userSelectedSoundRef.current) {
                // Донор пытается откатить дорожку: повторно отправляем команду выбора пользователя
                sendDonorSetting('sound', userSelectedSoundRef.current);
              }
              return;
            }
            setCurrentSound(data.value);
            try {
              localStorage.setItem('mediabox_pref_sound', data.value);
            } catch (_) {}
          } else if (data.key === 'quality' && typeof data.value === 'string') {
            // Если действует пользовательский лок выбора качества, блокируем промежуточные откаты HLS ABR
            if (Date.now() < userQualityLockUntilRef.current) {
              if (userSelectedQualityRef.current && data.value !== userSelectedQualityRef.current) {
                sendDonorSetting('quality', userSelectedQualityRef.current);
              }
              return;
            }
            setCurrentQuality(data.value);
            try {
              localStorage.setItem('mediabox_pref_quality', data.value);
            } catch (_) {}
          } else if (data.key === 'cc' && typeof data.value === 'string') {
            setCurrentCc(data.value);
          }
        }

        // Если донор встал на паузу от клавиатуры или внешнего клика — мгновенно продолжаем воспроизведение
        if (data.event === 'pause' || data.type === 'pause' || data.status === 'pause') {
          const ifr = donorIframeRef.current;
          if (ifr && ifr.contentWindow) {
            ifr.contentWindow.postMessage({ event: 'play' }, '*');
            ifr.contentWindow.postMessage({ api: 'play' }, '*');
            ifr.contentWindow.postMessage({ command: 'play' }, '*');
          }
        }

        // Защита от попыток перемотки эфира (Anti-Seek Watchdog): немедленный возврат к реальному таймкоду без вылета за EOF.
        // Игнорируем эхо-сики во время стартового окна (первые 4 с) и до подтвержденного старта воспроизведения.
        const isStartupSeekPhase = !isLivePlayingRef.current || !livePlayStartAtRef.current || (Date.now() - livePlayStartAtRef.current < 4000);
        if (!isStartupSeekPhase && (data.event === 'seek' || data.event === 'seeking' || data.type === 'seek' || data.action === 'seek')) {
          const ifr = donorIframeRef.current;
          if (ifr && ifr.contentWindow) {
            // Живая эфирная точка: elapsedSec мог замерзнуть вместе с уснувшим OSD-таймером
            const currentLiveSec = getLiveGridSec();
            const currentCatalogDur = scheduleStateRef.current.currentItem?.durationSec || 7200;
            const currentMaxDur = (actualDurationRef.current && actualDurationRef.current >= 300) ? actualDurationRef.current : currentCatalogDur;
            const safeSeekSec = Math.min(currentLiveSec, Math.max(0, currentMaxDur - 10));
            ifr.contentWindow.postMessage({ event: 'seek', time: safeSeekSec }, '*');
            ifr.contentWindow.postMessage({ api: 'seek', set: safeSeekSec }, '*');
            ifr.contentWindow.postMessage({ command: 'seek', time: safeSeekSec }, '*');
            ifr.contentWindow.postMessage({ event: 'play' }, '*');
          }
        }

        // Синхронизация прямого эфира (Live TV Sync Watchdog): стрим обязан сидеть на эфирной точке сетки.
        // Детекция ведётся по ДРЕЙФУ позиции донора от живого таймкода сетки, а не только по старту с нуля:
        // прежнее окно rawPos <= 30 пропускало гонку «плеер загрузился раньше подхвата эфира», когда донор
        // после потерянного seek-handshake стартовал на 40..600+ сек и навсегда выпадал из эфирной сетки,
        // оставаясь на воспроизводимом, но несинхронизированном потоке.
        if (
          data.event === 'timeupdate' || 
          data.event === 'viewProgress' || 
          data.type === 'timeupdate' || 
          data.event === 'time' || 
          data.type === 'time'
        ) {
          const rawPos = data.time ?? data.currentTime ?? data.position;
          if (typeof rawPos === 'number' && rawPos >= 0) {
            // Живая эфирная точка: elapsedSec может быть заморожен спящим OSD-таймером
            const currentLiveSec = getLiveGridSec();
            const currentCatalogDur = scheduleStateRef.current.currentItem?.durationSec || 7200;
            const currentMaxDur = (actualDurationRef.current && actualDurationRef.current >= 300) ? actualDurationRef.current : currentCatalogDur;
            const safeSeekSec = Math.min(currentLiveSec, Math.max(0, currentMaxDur - 10));
            // СТРАХОВКА «ПЕРВЫЙ PLAY С НУЛЯ»: воспроизведение началось, но донор в первые
            // ~4 секунды после старта докладывает позицию близкую к нулю при эфирной точке > 60 с —
            // значит seek-рукопожатие не применилось. Однократно форсируем seek к эфирной точке
            // (перегрузка iframe в этом окне запрещена guard'ом Live Sync Watchdog'а).
            if (
              isLivePlayingRef.current &&
              !initialSeekConfirmedRef.current &&
              livePlayStartAtRef.current &&
              Date.now() - livePlayStartAtRef.current < 4000 &&
              rawPos < 10 &&
              currentLiveSec > 60
            ) {
              initialSeekConfirmedRef.current = true;
              const ifr = donorIframeRef.current;
              if (ifr && ifr.contentWindow) {
                ifr.contentWindow.postMessage({ event: 'seek', time: safeSeekSec }, '*');
                ifr.contentWindow.postMessage({ api: 'seek', set: safeSeekSec }, '*');
                ifr.contentWindow.postMessage({ command: 'seek', time: safeSeekSec }, '*');
              }
            }
            // Дрейф позиции донора от эфира: > 0 — стрим отстаёт от сетки, < 0 — опережает
            const driftSec = currentLiveSec - rawPos;
            // Детект неэффективного seek: после единственной перезагрузки донор всё равно
            // у нуля при большой живой точке — дальнейшие перезагрузки только сбрасывают
            // воспроизведение, не приближая к эфиру. Прекращаем дёргать плеер на этом тайтле.
            if (resyncAttemptsRef.current >= 1 && rawPos < 60 && currentLiveSec > 300) {
              seekIneffectiveRef.current = true;
            }
            // Свежий слот (эфир начался < 60 сек назад) законно играет с нуля — дрейф не лечим
            const isFreshSlotStart = currentLiveSec <= 60;
            // Warm-up период старта: в первые 10 секунд воспроизведения или пока донор
            // инициализирует и буферизует стрим, перезагрузка iframe строго запрещена
            const isWarmupPhase = !livePlayStartAtRef.current || (Date.now() - livePlayStartAtRef.current < 10000);
            const shouldResync =
              // Ресинк через перезагрузку iframe разрешён ТОЛЬКО после подтверждённого
              // старта воспроизведения и завершения начального warm-up окна:
              // до завершения warm-up программная перезагрузка iframe.src блокируется
              // политикой автоплея браузера и срывает начальную буферизацию.
              isLivePlayingRef.current &&
              !isWarmupPhase &&
              !isFreshSlotStart &&
              resyncAttemptsRef.current < 1 && !seekIneffectiveRef.current &&
              Date.now() - lastLiveSyncSeekRef.current > 10000 &&
              // Отставание либо опережение эфира больше допустимого порога дрейфа
              Math.abs(driftSec) >= 45;
            if (shouldResync) {
              lastLiveSyncSeekRef.current = Date.now();
              livePlayStartAtRef.current = 0; // Для перезагруженного фрейма возобновляем warm-up guard
              resyncAttemptsRef.current += 1;
              const ifr = donorIframeRef.current;
              if (ifr) {
                // Донор Liftw не поддерживает postMessage 'seek' в iframe: перезагружаем src
                // с актуальным эфирным таймкодом start=<safeSeekSec>&time=<safeSeekSec>&t=<safeSeekSec>
                try {
                  const currentSrc = ifr.src;
                  if (currentSrc && /^https?:\/\//i.test(currentSrc)) {
                    let cleanSrc = currentSrc.replace(/[?&](start|t|time|timecode)=\d+/g, '');
                    if (cleanSrc.includes('?&')) cleanSrc = cleanSrc.replace('?&', '?');
                    if (cleanSrc.endsWith('?')) cleanSrc = cleanSrc.slice(0, -1);
                    const sep = cleanSrc.includes('?') ? '&' : '?';
                    ifr.src = `${cleanSrc}${sep}start=${safeSeekSec}&time=${safeSeekSec}&t=${safeSeekSec}&autoplay=1`;
                  }
                } catch (_) {}
              }
            }
          }
        }
        // Обработка сообщений плеера Liftw о фактическом воспроизведении
      } catch (_) {}
    };

    window.addEventListener('message', handleTvMessage);
    return () => {
      window.removeEventListener('message', handleTvMessage);
    };
  }, [queryDonorSettings, sendDonorSetting, getLiveGridSec, advanceToNextItem, getEffectiveSchedule]);

  // 3. ОПТИМИЗАЦИЯ CPU (SLEEP MODE ДЛЯ ТАЙМЕРА):
  // Таймер 1 сек работает ИСКЛЮЧИТЕЛЬНО пока открыто OSD (isControlsVisible === true).
  // Когда OSD скрыто, таймер спит и расходует 0.0% CPU!
  const isInitialOsdRef = useRef(true);
  useEffect(() => {
    if (!isControlsVisible) return;

    if (!isInitialOsdRef.current) {
      // Синхронизируем состояние немедленно при пробуждении OSD (после сна)
      setScheduleState(getEffectiveSchedule());
    }
    isInitialOsdRef.current = false;

    const interval = setInterval(() => {
      // Скрытая вкладка: не гоняем ре-рендер плеера каждую секунду (браузер и так
      // душит интервалы, а актуальное состояние подтянет visibility-эффект №5).
      if (document.hidden) return;
      setScheduleState(prevState => {
        const fresh = getEffectiveSchedule();
        if (fresh.currentItem.id !== prevState.currentItem.id || 
            fresh.currentItem.episode !== prevState.currentItem.episode ||
            fresh.slotIndex !== prevState.slotIndex) {
          return fresh;
        }
        return {
          ...fresh,
          initialTimecode: fresh.elapsedSec,
          elapsedSec: fresh.elapsedSec,
          progressPercent: fresh.progressPercent
        };
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [channel, isControlsVisible]);

  // 4. ТОЧНЫЕ ТАЙМЕРЫ СЛОТА (КОГДА OSD СПИТ):
  // Один взвод на смену тайтла: переход в следующую секунду слота + упреждающий
  // прогрев следующего тайтла за 45 секунд до конца текущего.
  // Раньше эффект зависел от remainingSec и пересоздавал таймеры каждую секунду
  // вместе с секундным интервалом OSD — лишняя работа главного потока вхолостую.
  const scheduleItemKey = `${scheduleState.currentItem.id}:${scheduleState.currentItem.episode ?? ''}:${scheduleState.nextItem?.id ?? ''}`;
  useEffect(() => {
    const fresh = getEffectiveSchedule();
    const remainingSec = fresh.remainingSec;
    const timers: ReturnType<typeof setTimeout>[] = [];

    timers.push(setTimeout(() => {
      setScheduleState(getEffectiveSchedule());
    }, Math.max(1000, remainingSec * 1000)));

    // 4.1 Упреждающий прогрев следующего тайтла: точный таймер на (remaining-45)с,
    // а не опрос каждую секунду. На saveData/2g прогрев не делаем вовсе.
    if (!isDataSaverMode() && fresh.nextItem) {
      const next = fresh.nextItem;
      const warm = () => prewarmStream(next.id, {
        title: next.title,
        original_title: next.origin_title,
        year: next.year,
        type: next.type === 'tv' ? 'tv' : 'movie'
      }, language);
      if (remainingSec <= 45) {
        warm();
      } else {
        timers.push(setTimeout(warm, (remainingSec - 45) * 1000));
      }
    }

    return () => timers.forEach(clearTimeout);
    // scheduleItemKey encapsulates currentItem/nextItem identity (see above)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel, scheduleItemKey, language]);

  // 5. СИНХРОНИЗАЦИЯ СЕТКИ ПРИ ПРОБУЖДЕНИИ ВКЛАДКИ (Page Visibility API):
  // При возврате пользователя из другой вкладки или после разблокировки экрана
  // моментально обновляем расписание до точной текущей секунды
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setScheduleState(getEffectiveSchedule());
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [channel]);

  const loadStreamRef = useRef<((bypassCache?: boolean) => Promise<void>) | null>(null);

  // Подгрузка видеопотока из Liftw с поддержкой персистентного кэша и аварийного обновления
  useEffect(() => {
    let isCancelled = false;
    const { currentItem } = scheduleState;
    const cacheKey = `liftw_stream_v4_${currentItem.id}_${currentItem.type}`;
    const minRealisticSec = currentItem.type === 'tv' ? 300 : 1500;

    const loadStream = async (bypassCache = false) => {
      setIsLoadingStream(true);
      setStreamError(false);

      if (bypassCache) {
        // Принудительный сброс локального кеша при падении или повторе
        clientCache.remove(cacheKey);
        actualDurationRef.current = null;
      } else {
        // 1. Проверяем локальный кэш (синхронный localStorage и асинхронный IndexedDB)
        const cached = clientCache.get<any>(cacheKey) || (await clientCache.getAsync<any>(cacheKey));
        if (cached && cached.iframe && !isCancelled) {
          if (cached.durationSec && cached.durationSec >= minRealisticSec) {
            actualDurationRef.current = cached.durationSec;
            // Если фильм/серия фактически завершились до конца слота сетки, переходим к следующему тайтлу
            if (scheduleState.elapsedSec >= cached.durationSec - 25 && scheduleState.nextItem && scheduleState.nextItem.id !== currentItem.id) {
              advanceToNextItem();
              return;
            }
          }
          setIframeUrl(cached.iframe);
          setIsLoadingStream(false);
          return;
        }

        // 1.1 Подхват активного in-flight запроса предпрогрева (если канал предпрогревался в каталоге)
        if (inFlightStreamMap.has(cacheKey)) {
          try {
            const prewarmed = await inFlightStreamMap.get(cacheKey);
            if (prewarmed && prewarmed.iframe && !isCancelled) {
              fallbackAttemptsRef.current = 0;
              if (prewarmed.durationSec && prewarmed.durationSec >= minRealisticSec) {
                actualDurationRef.current = prewarmed.durationSec;
                if (scheduleState.elapsedSec >= prewarmed.durationSec - 25 && scheduleState.nextItem && scheduleState.nextItem.id !== currentItem.id) {
                  advanceToNextItem();
                  return;
                }
              }
              setIframeUrl(prewarmed.iframe);
              setIsLoadingStream(false);
              return;
            }
          } catch (_) {}
        }
      }

      try {
        const query = new URLSearchParams({
          tmdb: String(currentItem.id),
          type: currentItem.type === 'tv' ? 'tv' : 'movie',
          title: currentItem.title,
          original_title: currentItem.origin_title || '',
          year: currentItem.year
        });

        if (bypassCache) {
          query.set('bypass_cache', 'true');
        }

        // Запрос с умным повтором (2 попытки) и расширенным таймаутом (14 сек) для слабого интернета
        const res = await fetchWithRetry(`${CF_API_BASE}/liftw?${query.toString()}`, {
          maxRetries: 2,
          baseDelayMs: 300,
          maxDelayMs: 1500,
          signal: timeoutSignal(14000)
        });

        if (!res.ok) throw new Error(`Поток недоступен (${res.status})`);
        const data = await res.json() as any;

        if (data && data.iframe && !isCancelled) {
          fallbackAttemptsRef.current = 0;
          // Сохраняем в кэш на 90 дней (7776000 сек) для фильмов и сериалов
          const ttlSeconds = 7776000;
          clientCache.set(cacheKey, data, ttlSeconds);
          if (data.durationSec && data.durationSec >= minRealisticSec) {
            actualDurationRef.current = data.durationSec;
            // Если фильм/серия фактически завершились до конца слота сетки, переходим к следующему тайтлу
            if (scheduleState.elapsedSec >= data.durationSec - 25 && scheduleState.nextItem && scheduleState.nextItem.id !== currentItem.id) {
              advanceToNextItem();
              return;
            }
          }
          setIframeUrl(data.iframe);
          setIsLoadingStream(false);
        } else if (!isCancelled) {
          throw new Error('Пустой iframe');
        }
      } catch (err) {
        if (!isCancelled) {
          console.error('[MediaBoxTv] Ошибка загрузки потока:', err);
          // При ошибке очищаем поврежденный кэш, чтобы при следующем запросе источник обновился
          clientCache.remove(cacheKey);

          // Бесшовный авто-фолбэк: если фильм отсутствует на доноре Liftw (404),
          // автоматически подхватываем следующий тайтл сетки вещания (до 2 попыток)
          if (fallbackAttemptsRef.current < 2 && scheduleState.nextItem && scheduleState.nextItem.id !== currentItem.id) {
            fallbackAttemptsRef.current += 1;
            advanceToNextItem();
            return;
          }

          setStreamError(true);
          setIsLoadingStream(false);
        }
      }
    };

    loadStreamRef.current = loadStream;
    loadStream(false);

    return () => {
      isCancelled = true;
    };
  }, [scheduleState.currentItem.id, scheduleState.currentItem.episode, scheduleState.slotIndex, channel.id, advanceToNextItem]);

  const { currentItem, nextItem, formattedNextTime } = scheduleState;
  const isSeries = currentItem.type === 'tv';

  // Вычисляем безопасный таймкод с учетом реальной длительности потока из манифеста донора.
  // Защита от циклического перезапуска: если эфир вышел за фактическую длительность, не делаем modulo (который сбрасывал на 2:38),
  // а удерживаем воспроизведение за 10 секунд до финала в ожидании естественного перехода сетки на следующий тайтл
  const catalogDuration = currentItem.durationSec || 7200;
  const minRealisticSec = isSeries ? 300 : 1500;
  const validActual = (actualDurationRef.current && actualDurationRef.current >= minRealisticSec)
    ? actualDurationRef.current
    : null;
  const maxDuration = validActual || catalogDuration;

  // Начальный таймкод трансляции: всегда берем актуальный elapsedSec эфира
  const broadcastStartSec = Math.floor(scheduleState.elapsedSec || 0);

  let safeTimecode: number;
  if (broadcastStartSec >= maxDuration) {
    safeTimecode = Math.max(0, maxDuration - 15);
  } else {
    safeTimecode = Math.max(0, Math.floor(broadcastStartSec));
  }
  const finalTimecode = Math.min(safeTimecode, Math.max(0, maxDuration - 15));
  // Актуальный таймкод слота для ручного запуска эфира по тапу
  broadcastTimecodeRef.current = finalTimecode;

  // Фиксируем таймкод запуска один раз на слот/тайтл: живой elapsedSec растёт каждую секунду,
  // но URL плеера и iframe не должны пересобираться/перезагружаться в реальном времени,
  // иначе трансляция сбрасывается в начало и не стартует. Актуальная синхронизация эфира
  // выполняется Live Sync Watchdog ниже.
  const stableInitialTimecode = useMemo(
    () => finalTimecode,
    [currentItem.id, currentItem.season, currentItem.episode, scheduleState.slotIndex, iframeUrl]
  );

  // Диагностика старта эфира: помогает увидеть, с каким таймкодом реально монтируется плеер
  // и совпадает ли он с реальной длительностью донора (иначе донор сбрасывает в 0:00).
  useEffect(() => {
    if (!iframeUrl) return;
    console.debug('[MediaBoxTv] timecode lock', {
      channel: channel.id,
      item: currentItem.id,
      slotIndex: scheduleState.slotIndex,
      elapsedSec: scheduleState.elapsedSec,
      actualDuration: actualDurationRef.current,
      catalogDuration: currentItem.durationSec,
      finalTimecode,
      stableInitialTimecode,
      iframeUrl,
    });
  }, [iframeUrl, stableInitialTimecode, channel.id, currentItem.id, scheduleState.slotIndex, scheduleState.elapsedSec, currentItem.durationSec, finalTimecode]);

  return (
    <div 
      className={
        isMinimized
          ? "fixed bottom-20 right-3 sm:right-6 z-50 w-72 sm:w-80 rounded-2xl overflow-hidden shadow-2xl border border-white/20 bg-black flex flex-col select-none pointer-events-auto transition-all animate-fade-in group cursor-pointer"
          : isFullscreen
            ? "fixed inset-0 z-50 bg-black flex flex-col select-none overflow-hidden"
            : "fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-2 sm:p-6 select-none overflow-hidden"
      }
      onClick={isMinimized ? onExpand : isFullscreen ? triggerUserActivity : onClose}
      onMouseMove={triggerUserActivity}
      onTouchStart={triggerUserActivity}
    >
      {/* Обертка для оконного режима: объединяет плеер и правый сайдбар на десктопе */}
      <div 
        className={
          isMinimized
            ? "relative w-full h-full flex flex-col"
            : isFullscreen
              ? "w-full h-full flex flex-col"
              : "relative w-full max-w-6xl xl:max-w-7xl flex flex-col lg:flex-row items-center lg:items-stretch justify-center gap-4 max-h-[92vh]"
        }
      >
        {/* Колонка плеера: включает плашку звука сверху и плашку «ДАЛЕЕ» снизу в вертикальном/оконном режиме */}
        <div className={isMinimized ? "w-full h-full flex flex-col" : isFullscreen ? "w-full h-full flex flex-col" : "flex-1 w-full flex flex-col items-center justify-center max-w-full"}>
          
          {/* Вспомогательный Smart Audio Badge над плеером в вертикальном/оконном режиме со стрелкой на шестеренку */}
          {showAudioBadge && !isLoadingStream && !streamError && !isFullscreen && !isMinimized && (
            <div className="w-full flex justify-end pb-2 pointer-events-auto">
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  setShowAudioBadge(false);
                  setIsSettingsOpen(true);
                  triggerUserActivity();
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gradient-to-r from-blue-600 via-indigo-600 to-purple-600 text-white text-[11px] sm:text-xs font-bold shadow-xl border border-white/20 cursor-pointer backdrop-blur-md select-none animate-pulse"
                title={t('clickToHide') || 'Нажмите, чтобы скрыть'}
              >
                <span>🎧 {t('audioLanguageHint') || 'Переключи язык аудио здесь'}</span>
                <span className="text-amber-300 font-black text-sm shrink-0">⚙️</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAudioBadge(false);
                  }}
                  className="ml-1 text-white/70 hover:text-white text-xs font-bold p-0.5 shrink-0 cursor-pointer"
                  aria-label={t('close') || 'Закрыть'}
                >
                  ✕
                </button>
              </div>
            </div>
          )}

          {/* 1. Контейнер видеоплеера: в оконном режиме flex-1 aspect-video, в полноэкранном — 100% viewport */}
          <div 
            ref={videoBoxRef}
            className={
              isMinimized
                ? "relative w-full aspect-video rounded-2xl overflow-hidden bg-black flex flex-col"
                : isFullscreen
                  ? "relative w-full h-full flex flex-col bg-black overflow-hidden"
                  : "relative w-full aspect-video rounded-2xl overflow-hidden shadow-2xl border border-white/15 bg-black flex flex-col"
            }
            onClick={(e) => {
              if (isMinimized && onExpand) {
                e.stopPropagation();
                onExpand();
                return;
              }
              e.stopPropagation();
              triggerUserActivity();
            }}
            onDoubleClick={(e) => {
              if (!isMinimized) {
                e.stopPropagation();
                toggleFullscreen();
              }
            }}
          >
            {/* 1.1 Компактная плашка управления мини-плеером (PiP) */}
            {isMinimized && (
              <div 
                className="absolute top-0 left-0 right-0 z-40 px-3 py-2 flex items-center justify-between bg-gradient-to-b from-black/90 via-black/50 to-transparent pointer-events-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <div 
                  className="flex items-center gap-1.5 min-w-0 cursor-pointer"
                  onClick={onExpand}
                >
                  <span className="font-bold text-white text-xs truncate max-w-[130px]">
                    {getChannelName(channel, language)}
                  </span>
                  <span className="w-2 h-2 rounded-full bg-red-600 animate-pulse shrink-0" />
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {onExpand && (
                    <button
                      type="button"
                      onClick={onExpand}
                      className="w-7 h-7 rounded-lg flex items-center justify-center bg-white/15 hover:bg-white/25 active:scale-95 text-white transition-all cursor-pointer border border-white/15 text-xs font-bold"
                      title={t('expand') || 'Развернуть'}
                      aria-label={t('expand') || 'Развернуть'}
                    >
                      ⤢
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onClose}
                    className="w-7 h-7 rounded-lg flex items-center justify-center bg-red-600/80 hover:bg-red-600 active:scale-95 text-white transition-all cursor-pointer border border-white/15 text-xs font-bold"
                    title={t('close') || 'Закрыть'}
                    aria-label={t('close') || 'Закрыть'}
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}

            {/* 2. Верхний скрывающийся OSD-бар: Кнопка Назад, Свернуть, Название канала, Шестеренка */}
            {!isMinimized && (
              <div 
                className={`absolute top-0 left-0 right-0 z-40 px-4 py-3 flex items-center justify-between bg-gradient-to-b from-black/85 via-black/40 to-transparent transition-opacity duration-300 pointer-events-none ${
                  isControlsVisible ? 'opacity-100' : 'opacity-0'
                }`}
                style={isFullscreen ? { paddingTop: 'calc(0.75rem + env(safe-area-inset-top))' } : undefined}
              >
                {/* Слева: кнопка закрытия ✕ и кнопка сворачивания в мини-плеер ⤓ */}
                <div className={`flex items-center gap-1.5 ${isControlsVisible ? 'pointer-events-auto' : 'pointer-events-none'}`}>
                  <button
                    type="button"
                    onClick={onClose}
                    className="w-10 h-10 rounded-full flex items-center justify-center bg-white/10 hover:bg-white/20 active:scale-95 text-white transition-all cursor-pointer backdrop-blur-md border border-white/10"
                    aria-label={t('tvBackToChannels')}
                    title={t('close') || 'Закрыть'}
                  >
                    ✕
                  </button>
                  {onMinimize && !isFullscreen && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onMinimize();
                      }}
                      className="w-10 h-10 rounded-full flex items-center justify-center bg-white/10 hover:bg-white/20 active:scale-95 text-white transition-all cursor-pointer backdrop-blur-md border border-white/10"
                      aria-label={t('minimize') || 'Свернуть'}
                      title={t('minimize') || 'Свернуть'}
                    >
                      <span className="text-sm font-bold">⤓</span>
                    </button>
                  )}
                </div>

              {/* По центру: плавающая полупрозрачная капсула с названием канала и бейджем ЭФИР */}
              <div className={`flex items-center gap-2 px-3 sm:px-4 py-1.5 rounded-full bg-black/60 backdrop-blur-md border border-white/10 shadow-lg ${isControlsVisible ? 'pointer-events-auto' : 'pointer-events-none'}`}>
                <span className="font-bold text-white text-xs sm:text-sm tracking-wide truncate max-w-[130px] sm:max-w-xs">
                  {getChannelName(channel, language)}
                </span>
                <span className="inline-flex items-center gap-1 bg-red-600 text-white text-[9px] sm:text-[10px] font-black uppercase px-2 py-0.5 rounded shadow tracking-wider shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  {t('tvLive')}
                </span>
              </div>

              {/* Справа: Наша фирменная кнопка настроек (звук, качество, субтитры) */}
              <div className={`flex items-center ${isControlsVisible ? 'pointer-events-auto' : 'pointer-events-none'}`}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsSettingsOpen(prev => !prev);
                    triggerUserActivity();
                  }}
                  className={`w-10 h-10 rounded-full flex items-center justify-center transition-all cursor-pointer backdrop-blur-md border ${
                    isSettingsOpen 
                      ? 'bg-amber-500 text-black border-amber-400 font-bold shadow-lg scale-105' 
                      : 'bg-white/10 hover:bg-white/20 active:scale-95 text-white border-white/10'
                  }`}
                  title={t('tvSettings')}
                  aria-label={t('tvSettings')}
                >
                  <span className="text-base">⚙️</span>
                </button>
              </div>
            </div>
          )}

          {/* 3. Рабочая область плеера с защитным экраном против паузы */}
            <div className="relative flex-1 w-full h-full flex items-center justify-center bg-black overflow-hidden">
              {/* Плашка «Tap to play» в полноэкранном режиме под верхним OSD */}
              {isFullscreen && !isLoadingStream && !streamError && !isLivePlaying && (
                <div 
                  className="absolute top-16 left-1/2 -translate-x-1/2 z-40 pointer-events-auto animate-fade-in"
                  style={{ top: 'calc(4rem + env(safe-area-inset-top, 0px))' }}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleTriggerPlay();
                    }}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 text-black text-xs font-black shadow-2xl border border-white/25 cursor-pointer backdrop-blur-md select-none animate-pulse hover:scale-105 active:scale-95 transition-all"
                    title={t('tvTapToStart') || 'Тапните по экрану плеера для старта'}
                  >
                    <span className="text-sm shrink-0">👆</span>
                    <span className="tracking-wide uppercase text-[11px] font-black">{t('tvTapToStart') || 'Тапните по экрану плеера для старта'}</span>
                    <span className="text-xs font-black shrink-0">▶</span>
                  </button>
                </div>
              )}

              {isLoadingStream && (
                <div className="absolute inset-0 z-[35] flex flex-col items-center justify-center bg-black gap-3 text-white">
                  <div className="w-10 h-10 border-3 border-amber-500 border-t-transparent rounded-full animate-spin" />
                  <span className="text-xs font-medium text-white/80 tracking-wide">
                    {t('tvConnecting')}
                  </span>
                </div>
              )}

              {streamError && (
                <div className="absolute inset-0 z-[35] flex flex-col items-center justify-center bg-black gap-4 p-6 text-center text-white">
                  <div className="w-12 h-12 rounded-full border-2 border-white/20 flex items-center justify-center text-white/70 font-bold text-xl">
                    !
                  </div>
                  <div className="space-y-1">
                    <h3 className="font-bold text-lg">{t('tvStreamUnavailable')}</h3>
                    <p className="text-xs text-white/60 max-w-sm">
                      {t('tvStreamUnavailableDesc')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => loadStreamRef.current?.(true)}
                      className="px-4 py-2 rounded-xl bg-white/20 hover:bg-white/30 text-white font-bold text-xs shadow-lg active:scale-95 transition-all cursor-pointer"
                    >
                      {t('retry') || 'Повторить'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const nextChannel = siblingChannels.find(c => c.id !== channel.id) || siblingChannels[0];
                        onSelectChannel(nextChannel);
                      }}
                      className="px-4 py-2 rounded-xl bg-amber-500 text-black font-bold text-xs shadow-lg active:scale-95 transition-all cursor-pointer"
                    >
                      {t('tvNextChannel')}
                    </button>
                  </div>
                </div>
              )}

              {/* Адаптивный видеофрейм 16:9 (max-w-full max-h-full aspect-video) без обрезки краев на экранах любого формата */}
              <div 
                className="relative w-full h-full max-w-full max-h-full aspect-video flex items-center justify-center overflow-hidden"
              >
                {/* Видеоплеер с уникальным ключом для детерминированного перемонтирования при смене фильма или серии */}
                {iframeUrl && !streamError && (
                  <Player
                    key={`${channel.id}_${currentItem.id}_${currentItem.type}_${currentItem.season || ''}_${currentItem.episode || ''}_${scheduleState.slotIndex}`}
                    iframeUrl={iframeUrl}
                    initialTimecode={stableInitialTimecode}
                    targetEpisode={isSeries && currentItem.season ? { season: currentItem.season, episode: currentItem.episode || '1' } : undefined}
                    isTv={true}
                    onReady={handlePlayerReady}
                    externalIframeRef={donorIframeRef}
                  />
                )}

                {/* 5. ЭКРАН ЗАЩИТЫ ВИДЕО (БЛОКИРОВКА ПАУЗЫ ПОСЛЕ СТАРТА): */}
                {/* До старта потока (isLivePlaying=false) экран прозрачен: один нативный клик пользователя */}
                {/* запускает Play донора. После старта (isLivePlaying=true) экран наглухо блокируется от тапов-пауз. */}
                <div
                  className={`absolute inset-0 z-30 bg-transparent ${
                    isLivePlaying ? 'pointer-events-auto' : 'pointer-events-none'
                  }`}
                  style={{ touchAction: 'none' }}
                  onWheel={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    handleShieldTap();
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    toggleFullscreen();
                  }}
                />

                {/* 6. ГЛУХОЙ БАРЬЕР НИЖНЕЙ ЗОНЫ (ТАЙМЛАЙН И НАВЕРХУ ДОНОРСКИЕ МЕНЮ): */}
                {/* 100% блокирует клики по таймлайну и нативной шестеренке донора. Таймлайн виден, но не интерактивен. */}
                <div 
                  className="absolute bottom-0 left-0 right-0 h-11 z-30 bg-transparent pointer-events-auto"
                  style={{ touchAction: 'none' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    triggerUserActivity();
                  }}
                />

                {/* 7. ЕДИНСТВЕННЫЙ АКТИВНЫЙ ЭЛЕМЕНТ ВНИЗУ: КНОПКА ВО ВЕСЬ ЭКРАН */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFullscreen();
                    triggerUserActivity();
                  }}
                  className={`absolute bottom-2 right-2.5 z-40 w-8 h-8 rounded-lg bg-black/75 hover:bg-black/90 active:scale-95 text-white flex items-center justify-center transition-all cursor-pointer border border-white/20 backdrop-blur-md shadow-xl ${
                    isControlsVisible ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
                  }`}
                  title={t('tvFullscreen')}
                  aria-label={t('tvFullscreen')}
                >
                  {isFullscreen ? (
                    <span className="text-sm font-bold">✕</span>
                  ) : (
                    <span className="text-base font-bold leading-none">⛶</span>
                  )}
                </button>
              </div>

              {/* 8. НАШЕ СОБСТВЕННОЕ ВСПЛЫВАЮЩЕЕ МЕНЮ НАСТРОЕК (ПЕРЕВОД, КАЧЕСТВО, СУБТИТРЫ) */}
              {!isMinimized && isSettingsOpen && (
                <div 
                  data-settings-menu="true"
                  className="absolute inset-x-3 sm:inset-x-auto sm:right-4 top-16 z-50 max-w-sm sm:w-80 rounded-2xl bg-black/95 backdrop-blur-2xl border border-white/20 p-4 shadow-2xl text-white select-none animate-fade-in pointer-events-auto"
                  onClick={(e) => e.stopPropagation()}
                  onWheel={(e) => e.stopPropagation()}
                  onTouchMove={(e) => e.stopPropagation()}
                >
                  {/* Заголовок меню и кнопка закрытия */}
                  <div className="flex items-center justify-between pb-3 border-b border-white/10 mb-3">
                    <span className="font-extrabold text-xs uppercase tracking-wider text-white/90">
                      {t('tvSettings')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsSettingsOpen(false)}
                      className="w-6 h-6 rounded-full flex items-center justify-center text-white/60 hover:text-white bg-white/10 hover:bg-white/20 transition-all text-xs cursor-pointer"
                      aria-label={t('close')}
                    >
                      ✕
                    </button>
                  </div>

                  {/* Вкладки переключения: Перевод | Качество | Субтитры */}
                  <div className="flex p-1 bg-white/10 rounded-xl mb-3 gap-1 text-[11px] font-bold">
                    <button
                      type="button"
                      onClick={() => setActiveSettingsTab('sound')}
                      className={`flex-1 py-1.5 rounded-lg transition-all cursor-pointer ${
                        activeSettingsTab === 'sound'
                          ? 'bg-amber-500 text-black shadow font-black'
                          : 'text-white/70 hover:text-white'
                      }`}
                    >
                      {t('tvAudio')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveSettingsTab('quality')}
                      className={`flex-1 py-1.5 rounded-lg transition-all cursor-pointer ${
                        activeSettingsTab === 'quality'
                          ? 'bg-amber-500 text-black shadow font-black'
                          : 'text-white/70 hover:text-white'
                      }`}
                    >
                      {t('tvQuality')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveSettingsTab('cc')}
                      className={`flex-1 py-1.5 rounded-lg transition-all cursor-pointer ${
                        activeSettingsTab === 'cc'
                          ? 'bg-amber-500 text-black shadow font-black'
                          : 'text-white/70 hover:text-white'
                      }`}
                    >
                      {t('tvSubtitles')}
                    </button>
                  </div>

                  {/* Список доступных опций выбранной вкладки: плавная прокрутка всех 18+ дорожек */}
                  <div 
                    className="max-h-60 sm:max-h-72 overflow-y-auto space-y-1.5 pr-1.5 text-xs overscroll-contain touch-pan-y scrollbar-thin"
                    style={{ WebkitOverflowScrolling: 'touch' }}
                  >
                    {activeSettingsTab === 'sound' && (
                      soundList.length > 0 ? (
                        soundList.map((item) => {
                          const isSelected = item === currentSound;
                          return (
                            <button
                              key={item}
                              type="button"
                              onClick={() => {
                                selectSoundTrack(item);
                              }}
                              className={`w-full px-3 py-2 rounded-xl text-left flex items-center justify-between transition-all cursor-pointer border ${
                                isSelected
                                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300 font-bold'
                                  : 'bg-white/5 border-white/5 text-white/80 hover:bg-white/10 hover:text-white'
                              }`}
                            >
                              <span className="truncate pr-2">{item}</span>
                              {isSelected && <span className="text-amber-400 font-bold text-sm shrink-0">✓</span>}
                            </button>
                          );
                        })
                      ) : (
                        <div className="text-center py-4 text-white/50 text-[11px]">
                          {t('loading')}
                        </div>
                      )
                    )}

                    {activeSettingsTab === 'quality' && (
                      effectiveQualityList.map((item) => {
                        const isSelected = currentQuality 
                          ? item.toLowerCase() === currentQuality.toLowerCase() 
                          : item.toLowerCase() === 'auto';
                        return (
                          <button
                            key={item}
                            type="button"
                            onClick={() => {
                              selectQualityTrack(item);
                            }}
                            className={`w-full px-3 py-2 rounded-xl text-left flex items-center justify-between transition-all cursor-pointer border ${
                              isSelected
                                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300 font-bold'
                                : 'bg-white/5 border-white/5 text-white/80 hover:bg-white/10 hover:text-white'
                            }`}
                          >
                            <span className="truncate pr-2">{item}</span>
                            {isSelected && <span className="text-amber-400 font-bold text-sm shrink-0">✓</span>}
                          </button>
                        );
                      })
                    )}

                    {activeSettingsTab === 'cc' && (
                      ccList.length > 0 ? (
                        ccList.map((item) => {
                          const isSelected = item === currentCc;
                          return (
                            <button
                              key={item}
                              type="button"
                              onClick={() => {
                                sendDonorSetting('cc', item);
                                setCurrentCc(item);
                              }}
                              className={`w-full px-3 py-2 rounded-xl text-left flex items-center justify-between transition-all cursor-pointer border ${
                                isSelected
                                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300 font-bold'
                                  : 'bg-white/5 border-white/5 text-white/80 hover:bg-white/10 hover:text-white'
                              }`}
                            >
                              <span className="truncate pr-2">{item}</span>
                              {isSelected && <span className="text-amber-400 font-bold text-sm shrink-0">✓</span>}
                            </button>
                          );
                        })
                      ) : (
                        <div className="text-center py-4 text-white/50 text-[11px]">
                          {t('tvNoSubtitles')}
                        </div>
                      )
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Всплывающая плашка «Tap to play» под плеером до фактического старта воспроизведения */}
          {!isLoadingStream && !streamError && !isLivePlaying && !isFullscreen && !isMinimized && (
            <div className="w-full flex items-center justify-center mt-2.5 pointer-events-auto animate-fade-in">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleTriggerPlay();
                }}
                className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 text-black text-xs font-black shadow-xl border border-white/25 cursor-pointer backdrop-blur-md select-none animate-pulse hover:scale-105 active:scale-95 transition-all"
                title={t('tvTapToStart') || 'Тапните по экрану плеера для старта'}
              >
                <span className="text-sm shrink-0">👆</span>
                <span className="tracking-wide uppercase text-[11px] font-black">{t('tvTapToStart') || 'Тапните по экрану плеера для старта'}</span>
                <span className="text-xs font-black shrink-0">▶</span>
              </button>
            </div>
          )}

          {/* Плашка «ДАЛЕЕ» вынесена под плеер в вертикальном/оконном положении; в горизонтальном/полноэкранном режиме и PiP отсутствует */}
          {!isFullscreen && !isMinimized && (
            <div 
              onClick={(e) => e.stopPropagation()}
              className="w-full mt-3 px-4 py-2.5 rounded-xl bg-[#141b22]/90 backdrop-blur-xl border border-white/10 flex items-center justify-between text-xs text-white shadow-lg pointer-events-auto"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-amber-400 font-bold uppercase tracking-wider text-[10px] px-2 py-0.5 rounded bg-amber-400/10 border border-amber-400/20 shrink-0">
                  {t('tvNext')}
                </span>
                <span className="font-semibold text-white truncate text-xs sm:text-sm">
                  {getItemTitle(nextItem, language)} {nextItem.episode ? `(S${nextItem.season}E${nextItem.episode})` : ''}
                </span>
              </div>
              <span className="text-amber-300 font-mono text-xs font-bold shrink-0 ml-3">
                {t('tvAt')} {formattedNextTime}
              </span>
            </div>
          )}

          {/* Переход к тайтлу в каталоге: оверлей эфира сворачивается в компактный PiP, трансляция продолжается в углу поверх каталога */}
          {!isFullscreen && !isMinimized && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (onMinimize) {
                  onMinimize();
                }
                navigate(`/movie/${currentItem.id}?type=${currentItem.type === 'tv' ? 'series' : 'movie'}`);
              }}
              className="w-full mt-2 px-4 py-3 rounded-xl bg-gradient-to-r from-red-600 to-rose-600 text-white text-xs font-bold shadow-xl border border-white/15 flex items-center justify-center gap-2 active:scale-[0.98] transition-all cursor-pointer pointer-events-auto select-none"
            >
              <span>🎬</span>
              <span>{t('tvOpenInCatalog')}</span>
            </button>
          )}
        </div>

        {/* 7. Внешний сайдбар программы передач: строго при !isFullscreen, !isMinimized и только на десктопе (hidden lg:flex) */}
        {!isFullscreen && !isMinimized && (
          <aside 
            className="hidden lg:flex w-80 xl:w-96 rounded-2xl bg-[#141b22]/90 backdrop-blur-xl border border-white/10 p-4 flex-col gap-3 shadow-2xl overflow-hidden shrink-0 self-stretch"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div>
                <h3 className="font-bold text-white text-sm">{getChannelName(channel, language)}</h3>
                <span className="text-[11px] text-white/50">{t('tvProgram')}</span>
              </div>
            </div>

            {/* Список непрерывных тайтлов эфира с точным астрономическим временем старта */}
            <div className="flex-1 overflow-y-auto space-y-2 pr-1 hide-scrollbar">
              {getChannelUpcomingSchedule(channel).map((sched) => (
                <div 
                  key={`${sched.item.id}_${sched.item.episode || ''}_${sched.slotNum}`}
                  className={`flex items-center gap-3 p-2.5 rounded-xl border transition-all ${
                    sched.isCurrent 
                      ? 'bg-red-600/10 border-red-500/30 text-white' 
                      : 'bg-white/5 border-white/5 text-white/80 hover:bg-white/10'
                  }`}
                >
                  <img 
                    src={getTmdbImageUrl(sched.item.posterPath, 'w92')} 
                    alt={getItemTitle(sched.item, language)} 
                    className="w-10 h-14 rounded-lg object-cover bg-gray-800 shrink-0 shadow"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded font-bold ${
                        sched.isCurrent ? 'bg-red-600 text-white' : 'bg-white/10 text-white/70'
                      }`}>
                        {sched.formattedStartTime}
                      </span>
                      {sched.isTomorrow && (
                        <span className="text-[9px] font-bold text-amber-400/90 bg-amber-400/10 border border-amber-400/20 px-1 py-0.2 rounded">
                          +1д
                        </span>
                      )}
                      {sched.isCurrent && (
                        <span className="text-[10px] font-bold text-red-400 uppercase tracking-wider">
                          • {t('tvLive')}
                        </span>
                      )}
                    </div>
                    <h4 className="font-semibold text-xs text-white truncate mt-0.5">
                      {getItemTitle(sched.item, language)}
                    </h4>
                    <p className="text-[10px] text-white/50 truncate">
                      {sched.item.episodeTitle || `${sched.item.year} • ${Math.round(sched.item.durationSec / 60)} min`}
                    </p>
                  </div>
                </div>
              ))}
            </div>

            {/* Быстрое переключение других каналов */}
            <div className="border-t border-white/10 pt-3">
              <span className="text-[11px] font-bold text-white/60 uppercase tracking-wider block mb-2">
                {t('tvOtherChannels')}
              </span>
              <div className="flex gap-2 overflow-x-auto hide-scrollbar pb-1">
                {siblingChannels.map(ch => (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => onSelectChannel(ch)}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold shrink-0 transition-all border cursor-pointer ${
                      ch.id === channel.id 
                        ? 'bg-white text-black border-white' 
                        : 'bg-white/5 text-white border-white/10 hover:bg-white/15'
                    }`}
                  >
                    <span>{getChannelName(ch, language)}</span>
                  </button>
                ))}
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
