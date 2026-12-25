import { useEffect } from 'react';

/**
 * Закрытие модалок по Escape (десктопная клавиатура / внешний клавиатурный ввод).
 * Слушатель висит только пока модалка активна, снимается в cleanup.
 */
export function useEscapeKey(active: boolean, onEscape: () => void): void {
  useEffect(() => {
    if (!active) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onEscape();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [active, onEscape]);
}
