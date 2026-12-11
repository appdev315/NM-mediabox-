import { CF_API_BASE } from '../hooks/useApi';
import { WebApp } from '../telegram';

// Outbox: неудавшиеся облачные операции (офлайн, 5xx, нет initData) пишутся
// в локальную очередь и повторяются при следующей гидрации. Без этого
// офлайн-удаление молча пропадало, и гидрация воскрешала запись из облака.
const OUTBOX_KEY = 'mb_sync_outbox_v1';
const OUTBOX_MAX = 500;

interface SyncOp {
  kind: 'fav' | 'favClear' | 'histPost' | 'histDelete' | 'histClear';
  method?: 'POST' | 'DELETE';
  type?: string;
  id?: string;
  payload?: any;
}

const STORAGE_KEYS: Record<string, string> = {
  movie: 'favorites_movies',
  series: 'favorites_series',
  radio: 'favorites_radio',
  music: 'favorites_music',
  adult: 'adult_favorites',
};

const HISTORY_KEYS: Record<string, string> = {
  movie: 'history_movies',
  series: 'history_series',
  radio: 'history_radio',
  music: 'history_music',
};

export const favoritesManager = {
  // --- Outbox helpers ---
  getOutbox(): SyncOp[] {
    try {
      const raw = localStorage.getItem(OUTBOX_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  },

  saveOutbox(ops: SyncOp[]): void {
    try {
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(ops.slice(-OUTBOX_MAX)));
    } catch (_) {}
  },

  opKey(op: SyncOp): string {
    const id = String(op.id || op.payload?.itemId || op.payload?.id || '');
    return `${op.kind}|${op.type || ''}|${id}`;
  },

  enqueueOutbox(op: SyncOp): void {
    const key = this.opKey(op);
    // Последняя операция по ключу побеждает (POST затем DELETE по тому же id
    // оставляет только DELETE, и наоборот).
    const ops = this.getOutbox().filter((o: SyncOp) => this.opKey(o) !== key);
    ops.push(op);
    this.saveOutbox(ops);
  },

  async executeSyncOp(op: SyncOp): Promise<boolean> {
    const initData = WebApp?.initData || '';
    if (!initData) return false;
    const auth = { 'Authorization': `Bearer ${initData}` };
    try {
      let res: Response;
      if (op.kind === 'fav') {
        res = await fetch(`${CF_API_BASE}/user/favorites`, {
          method: op.method || 'POST',
          headers: { 'Content-Type': 'application/json', ...auth },
          body: JSON.stringify(op.payload || {}),
        });
      } else if (op.kind === 'favClear') {
        const url = op.type
          ? `${CF_API_BASE}/user/favorites/all?type=${encodeURIComponent(op.type)}`
          : `${CF_API_BASE}/user/favorites/all`;
        res = await fetch(url, { method: 'DELETE', headers: auth });
      } else if (op.kind === 'histPost') {
        res = await fetch(`${CF_API_BASE}/user/history`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...auth },
          body: JSON.stringify(op.payload || {}),
        });
      } else if (op.kind === 'histDelete') {
        res = await fetch(`${CF_API_BASE}/user/history`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', ...auth },
          body: JSON.stringify(op.payload || {}),
        });
      } else {
        res = await fetch(`${CF_API_BASE}/user/history/all`, { method: 'DELETE', headers: auth });
      }
      return res.ok;
    } catch (_) {
      return false;
    }
  },

  // Повторяет очередь по порядку; останавливается на первой неудаче,
  // чтобы не нарушать порядок POST/DELETE по одному id.
  async flushOutbox(): Promise<void> {
    const initData = WebApp?.initData || '';
    if (!initData) return;
    const ops = this.getOutbox();
    if (ops.length === 0) return;
    const remaining: SyncOp[] = [];
    for (let i = 0; i < ops.length; i++) {
      const ok = await this.executeSyncOp(ops[i]);
      if (!ok) {
        remaining.push(...ops.slice(i));
        break;
      }
    }
    this.saveOutbox(remaining);
  },

  async dispatchSyncOp(op: SyncOp): Promise<void> {
    if (!(await this.executeSyncOp(op))) {
      this.enqueueOutbox(op);
    }
  },

  // 1. Instant 0ms Read from Local Storage (с валидацией схемы: повреждённая
  // запись-не-массив роняла вызывающие list.some/filter в ErrorBoundary)
  getLocal(type: string): any[] {
    const key = STORAGE_KEYS[type] || `favorites_${type}`;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      console.error('[FavoritesManager] Local read error:', e);
      return [];
    }
  },

  // 1b. Read from History Storage (history_movies, history_series, etc.)
  getHistory(type: string): any[] {
    const key = HISTORY_KEYS[type] || `history_${type}`;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      console.error('[FavoritesManager] History read error:', e);
      return [];
    }
  },

  // 1c. Remove item from History Storage
  removeHistory(type: string, itemId: string | number): any[] {
    const key = HISTORY_KEYS[type] || `history_${type}`;
    const list = this.getHistory(type);
    const targetId = String(itemId);
    const updated = list.filter((i: any) => String(i.id) !== targetId);
    try {
      localStorage.setItem(key, JSON.stringify(updated));
    } catch (e) {}
    // Синкаем удаление в облако (раньше запись оставалась в D1 и возвращалась
    // на других устройствах); при неудаче операция уходит в outbox.
    this.dispatchSyncOp({
      kind: 'histDelete',
      type,
      id: targetId,
      payload: { itemId: targetId, type },
    }).catch(() => {});
    return updated;
  },

  // 1d. Add item to History Storage
  addHistory(type: string, item: any): any[] {
    const key = HISTORY_KEYS[type] || `history_${type}`;
    const list = this.getHistory(type);
    const targetId = String(item.id);
    const filtered = list.filter((i: any) => String(i.id) !== targetId);
    const updated = [item, ...filtered].slice(0, 50);
    try {
      localStorage.setItem(key, JSON.stringify(updated));
    } catch (e) {}
    // Non-blocking backup of watch position to Cloudflare D1
    this.syncHistoryToCloud(type, item);
    return updated;
  },

  // 1e. Fire-and-forget watch-history backup (movie/series resume, radio/music recents)
  async syncHistoryToCloud(type: string, item: any): Promise<void> {
    const itemId = String(item.id ?? '');
    if (!itemId) return;
    await this.dispatchSyncOp({
      kind: 'histPost',
      type,
      id: itemId,
      payload: {
        itemId,
        type,
        timecode: typeof item.timecode === 'number' ? item.timecode : 0,
      },
    }).catch(() => {});
  },

  // 1f. Merge cloud resume positions into locally known items (cross-device continue)
  async hydrateHistoryFromCloud(type: string): Promise<any[]> {
    // Сначала отдаём накопленные офлайн-операции (позиции и удаления),
    // иначе устаревшее облако перетрёт локальное состояние.
    await this.flushOutbox().catch(() => {});
    const localItems = this.getHistory(type);
    try {
      const initData = WebApp?.initData || '';
      if (!initData) return localItems;
      const res = await fetch(`${CF_API_BASE}/user/history`, {
        headers: { 'Authorization': `Bearer ${initData}` },
      });
      if (!res.ok) return localItems;
      const data = await res.json();
      const rows: any[] = Array.isArray(data.history) ? data.history : [];
      if (rows.length === 0) return localItems;
      const byId = new Map(rows.map((r: any) => [String(r.item_id), r]));
      let changed = false;
      const merged = localItems.map((item: any) => {
        const row = byId.get(String(item.id));
        if (row && typeof row.timecode === 'number' && row.timecode > (item.timecode || 0)) {
          changed = true;
          return { ...item, timecode: row.timecode };
        }
        return item;
      });
      // Облачные записи, которых локально нет (другое устройство): добавляем
      // стабами по id — метаданные D1 не хранит, карточка откроет страницу
      // тайтла по id, но без названия/постера до обогащения.
      const localIds = new Set(localItems.map((i: any) => String(i.id)));
      for (const row of rows) {
        const rowId = String(row.item_id);
        if (!localIds.has(rowId) && String(row.type || type) === type) {
          merged.push({ id: rowId, type: row.type || type, timecode: row.timecode || 0, _cloudOnly: true, updated_at: row.updated_at });
          changed = true;
        }
      }
      if (changed) {
        const key = HISTORY_KEYS[type] || `history_${type}`;
        try {
          localStorage.setItem(key, JSON.stringify(merged));
        } catch (_) {}
        return merged;
      }
      return localItems;
    } catch (_) {
      return localItems;
    }
  },

  // 2. Local Save + Background Cloud Sync
  add(type: string, item: any): any[] {
    const key = STORAGE_KEYS[type] || `favorites_${type}`;
    const list = this.getLocal(type);
    const cleanTargetId = String(item.id).replace(/^saavn_/, '');

    // Проверяем наличие элемента с учётом нормализации префиксов
    if (!list.some(i => String(i.id).replace(/^saavn_/, '') === cleanTargetId)) {
      const updated = [item, ...list];
      try {
        localStorage.setItem(key, JSON.stringify(updated));
      } catch (e) {}

      // Non-blocking background sync to Cloudflare D1 (исключая музыку — хранится строго локально на устройстве)
      if (type !== 'music') {
        this.syncItemToCloud('POST', type, item);
      }
      return updated;
    }
    return list;
  },

  // 3. Local Remove + Background Cloud Sync
  remove(type: string, itemId: string | number): any[] {
    const key = STORAGE_KEYS[type] || `favorites_${type}`;
    const list = this.getLocal(type);
    const targetId = String(itemId).replace(/^saavn_/, '');

    // Удаляем элемент, сопоставляя нормализованный ID (с префиксом или без)
    const updated = list.filter(i => String(i.id).replace(/^saavn_/, '') !== targetId);
    try {
      localStorage.setItem(key, JSON.stringify(updated));
    } catch (e) {}

    // Non-blocking background sync to Cloudflare D1 (исключая музыку)
    if (type !== 'music') {
      this.syncItemToCloud('DELETE', type, { id: targetId });
    }
    return updated;
  },

  // 4. Check if item is in favorites
  isFavorite(type: string, itemId: string | number): boolean {
    const list = this.getLocal(type);
    const targetId = String(itemId).replace(/^saavn_/, '');
    return list.some(i => String(i.id).replace(/^saavn_/, '') === targetId);
  },

  // 5. Non-blocking Cloud Sync Helper
  async syncItemToCloud(method: 'POST' | 'DELETE', type: string, item: any): Promise<void> {
    const op: SyncOp = {
      kind: 'fav',
      method,
      type,
      id: String(item.id ?? ''),
      payload: { ...item, type },
    };
    const ok = await this.executeSyncOp(op).catch(() => false);
    if (!ok) {
      // Офлайн/5xx/нет авторизации: в очередь, а не в никуда — иначе
      // гидрация воскресит удалённое или потеряет добавленное.
      this.enqueueOutbox(op);
      console.warn('[FavoritesManager] Cloud sync queued to outbox (offline or server unavailable)');
    }
  },

  // 5b. Non-blocking Cloud Clear for Favorites
  async clearCloud(type?: string): Promise<void> {
    const op: SyncOp = { kind: 'favClear', type: type || '' };
    if (!(await this.executeSyncOp(op).catch(() => false))) {
      this.enqueueOutbox(op);
      console.warn('[FavoritesManager] Cloud favorites clear queued to outbox');
    }
  },

  // 5c. Non-blocking Cloud Clear for History
  async clearCloudHistory(): Promise<void> {
    const op: SyncOp = { kind: 'histClear' };
    if (!(await this.executeSyncOp(op).catch(() => false))) {
      this.enqueueOutbox(op);
      console.warn('[FavoritesManager] Cloud history clear queued to outbox');
    }
  },

  // 6. Restore / Merge with Cloud Backup on App Launch
  async hydrateFromCloud(type: string): Promise<any[]> {
    // Отдаём накопленные офлайн-операции до чтения облака, иначе merge
    // вернёт локально удалённое (воскрешение) и потеряет добавленное офлайн.
    await this.flushOutbox().catch(() => {});
    const localItems = this.getLocal(type);
    if (type === 'music') {
      // Музыка и оффлайн-кэш строго локальны на устройстве: исключаем затирание и лимиты из облака
      return localItems;
    }
    try {
      const initData = WebApp?.initData || '';
      if (!initData) return localItems;

      const res = await fetch(`${CF_API_BASE}/user/favorites?type=${encodeURIComponent(type)}`, {
        headers: { 'Authorization': `Bearer ${initData}` }
      });

      if (!res.ok) return localItems;
      const data = await res.json();
      const cloudItems: any[] = data.favorites || [];

      if (!Array.isArray(cloudItems) || cloudItems.length === 0) return localItems;

      // Merge Cloud & Local (Local entries take precedence, missing cloud entries get appended)
      // Сопоставление по нормализованному ID: разные версии приложения пишут id с префиксом
      // saavn_ и без — сырое сравнение порождало дубли одного трека после гидрации.
      const normalizeId = (id: any) => String(id).replace(/^saavn_/, '');
      const mergedMap = new Map<string, any>();
      localItems.forEach(item => mergedMap.set(normalizeId(item.id), item));
      cloudItems.forEach(item => {
        const id = normalizeId(item.id);
        if (!mergedMap.has(id) && item.type === type) {
          mergedMap.set(id, item);
        }
      });

      const mergedList = Array.from(mergedMap.values());
      const key = STORAGE_KEYS[type] || `favorites_${type}`;
      localStorage.setItem(key, JSON.stringify(mergedList));
      return mergedList;
    } catch (e) {
      return localItems;
    }
  }
};
