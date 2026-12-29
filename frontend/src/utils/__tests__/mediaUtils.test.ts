import { describe, it, expect } from 'vitest';
import { 
  buildLiftwQuery, 
  deduplicateMediaList, 
  isRussianOrigin, 
  sortNumericKeys,
  isNonRussianLang,
  pickBestTmdbMatch,
  isSmartTvBrowser,
  pickForcedTvQuality,
  initialTvQualityLockState,
  tvQualityOnSetting,
  tvQualityOnStall,
  type TvQualityLockState
} from '../mediaUtils';

describe('Media Utilities (mediaUtils.ts)', () => {
  it('should serialize liftw query correctly', () => {
    const q1 = buildLiftwQuery({
      title: 'Интерстеллар',
      year: '2014',
      type: 'movie',
      tmdb: '157336',
      language: 'ru-RU'
    });

    const params = new URLSearchParams(q1);
    expect(params.get('title')).toBe('Интерстеллар');
    expect(params.get('year')).toBe('2014');
    expect(params.get('type')).toBe('movie');
    expect(params.get('tmdb')).toBe('157336');
  });

  it('should extract liftw_id if provided or prefixed', () => {
    const q = buildLiftwQuery({
      type: 'movie',
      tmdb: 'liftw_98765',
    });

    const params = new URLSearchParams(q);
    expect(params.get('liftw_id')).toBe('98765');
  });

  it('should deduplicate media items by composite key (type + title)', () => {
    const list = [
      { id: 1, title: 'Дюна', type: 'movie' },
      { id: 2, title: 'Дюна', type: 'movie' }, // duplicate title + type
      { id: 3, title: 'Дюна', type: 'tv' },    // different type (series) -> keep
      { id: 4, title: 'Матрица', type: 'movie' },
    ];

    const deduped = deduplicateMediaList(list);
    expect(deduped).toHaveLength(3);
    expect(deduped.map(i => i.id)).toEqual([1, 3, 4]);
  });

  it('should correctly detect Russian origin content', () => {
    expect(isRussianOrigin({ original_language: 'ru' })).toBe(true);
    expect(isRussianOrigin({ origin_country: ['RU'] })).toBe(true);
    expect(isRussianOrigin({ original_language: 'en' })).toBe(false);
    expect(isRussianOrigin({ origin_country: ['US'] })).toBe(false);
    expect(isRussianOrigin({ isDrama: true, original_language: 'ru' })).toBe(false);
  });

  it('should sort numeric keys naturally', () => {
    const keys = ['10', '2', '1', '20', '3'];
    expect(sortNumericKeys(keys)).toEqual(['1', '2', '3', '10', '20']);
  });

  it('should detect non-Russian languages', () => {
    expect(isNonRussianLang('en-US')).toBe(true);
    expect(isNonRussianLang('de-DE')).toBe(true);
    expect(isNonRussianLang('ru-RU')).toBe(false);
    expect(isNonRussianLang('ru')).toBe(false);
  });

  describe('pickBestTmdbMatch', () => {
    it('should correctly select Бригада (2002) over Женская бригада (2001) for query Бригада', () => {
      const candidates = [
        { id: 2222, name: 'Женская бригада', first_air_date: '2001-01-07', popularity: 15 },
        { id: 30877, name: 'Бригада', first_air_date: '2002-09-23', popularity: 40 },
        { id: 49875, name: "La Crim'", first_air_date: '1999-06-11', popularity: 5 }
      ];

      const match = pickBestTmdbMatch(candidates, 'Бригада', 2002);
      expect(match).not.toBeNull();
      expect(match?.id).toBe(30877);
      expect(match?.name).toBe('Бригада');
    });

    it('should correctly select Женская бригада (2001) when query is Женская бригада', () => {
      const candidates = [
        { id: 2222, name: 'Женская бригада', first_air_date: '2001-01-07', popularity: 15 },
        { id: 30877, name: 'Бригада', first_air_date: '2002-09-23', popularity: 40 },
      ];

      const match = pickBestTmdbMatch(candidates, 'Женская бригада', 2001);
      expect(match).not.toBeNull();
      expect(match?.id).toBe(2222);
      expect(match?.name).toBe('Женская бригада');
    });

    it('should reject completely unrelated candidates', () => {
      const candidates = [
        { id: 999, name: 'Королевство кривых зеркал', first_air_date: '1963-01-01', popularity: 2 }
      ];

      const match = pickBestTmdbMatch(candidates, 'Бригада', 2002);
      expect(match).toBeNull();
    });

    it('should detect Smart TV browsers by UA and reject desktop/mobile', () => {
      expect(isSmartTvBrowser('Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/538.1 (KHTML, like Gecko) SamsungBrowser/1.1 TV Safari/538.1')).toBe(true);
      expect(isSmartTvBrowser('Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 webOS.TV-2021')).toBe(true);
      expect(isSmartTvBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36')).toBe(false);
      expect(isSmartTvBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')).toBe(false);
      expect(isSmartTvBrowser('')).toBe(false);
    });

    it('should pick forced TV quality: 360p preferred, otherwise lowest available', () => {
      expect(pickForcedTvQuality(['1080p', '720p', '480p', '360p', '240p'])).toBe('360p');
      expect(pickForcedTvQuality(['1080', '720', '480'])).toBe('480');
      expect(pickForcedTvQuality(['auto', '720p'])).toBe('720p');
      expect(pickForcedTvQuality([])).toBeNull();
      expect(pickForcedTvQuality(['auto'])).toBeNull();
    });

    it('should adopt first TV quality deviation as manual pick, then hold it against ABR', () => {
      const start: TvQualityLockState = { ...initialTvQualityLockState(), base: '360p', allowed: '360p', current: '360p' };
      // Ручной выбор 720p в UI донора: принято, донора не дёргаем
      const manual = tvQualityOnSetting(start, '720p');
      expect(manual.shouldForce).toBe(false);
      expect(manual.state.allowed).toBe('720p');
      expect(manual.state.manualAdopted).toBe(true);
      // Дальнейший апгрейд ABR до 1080p: возвращаем к выбранным 720p
      const abr = tvQualityOnSetting(manual.state, '1080p');
      expect(abr.shouldForce).toBe(true);
      expect(abr.state.allowed).toBe('720p');
      // То же значение, что и allowed, — без команд
      expect(tvQualityOnSetting(manual.state, '720p').shouldForce).toBe(false);
    });

    it('should drop to base and hard-lock after a stall on elevated TV quality', () => {
      const manual: TvQualityLockState = { base: '360p', allowed: '720p', current: '720p', manualAdopted: true, hardLocked: false };
      const stalled = tvQualityOnStall(manual);
      expect(stalled.shouldForce).toBe(true);
      expect(stalled.state.allowed).toBe('360p');
      expect(stalled.state.hardLocked).toBe(true);
      // После hard lock ручной выбор больше не принимается
      const after = tvQualityOnSetting(stalled.state, '1080p');
      expect(after.shouldForce).toBe(true);
      expect(after.state.allowed).toBe('360p');
    });

    it('should only re-confirm allowed on stall at or below the TV base quality', () => {
      const atBase: TvQualityLockState = { base: '360p', allowed: '360p', current: '360p', manualAdopted: false, hardLocked: false };
      const res = tvQualityOnStall(atBase);
      expect(res.shouldForce).toBe(true);
      expect(res.state.allowed).toBe('360p');
      expect(res.state.hardLocked).toBe(false);
      // Ручной выбор ниже base (240p): stall не поднимает качество обратно
      const low: TvQualityLockState = { ...atBase, allowed: '240p', current: '240p', manualAdopted: true };
      const lowRes = tvQualityOnStall(low);
      expect(lowRes.state.allowed).toBe('240p');
      expect(lowRes.state.hardLocked).toBe(false);
    });

    it('should handle movie title matching with release_date', () => {
      const candidates = [
        { id: 101, title: 'Брат', release_date: '1997-05-17', popularity: 30 },
        { id: 102, title: 'Брат 2', release_date: '2000-05-11', popularity: 35 },
      ];

      const match = pickBestTmdbMatch(candidates, 'Брат', 1997);
      expect(match?.id).toBe(101);
    });
  });
});

