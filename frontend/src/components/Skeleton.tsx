interface PosterGridSkeletonProps {
  count?: number;
  /** Класс соотношения сторон карточки: по умолчанию постеры 2/3, для Adult/Radio — 4/3 */
  aspectClassName?: string;
  columnsClassName?: string;
}

/**
 * Скелетоны карточек вместо спиннера на пустом экране:
 * геометрия сетки финальная, поэтому нет layout-shift при приходе данных.
 */
export function PosterGridSkeleton({
  count = 12,
  aspectClassName = 'aspect-[2/3]',
  columnsClassName = 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6',
}: PosterGridSkeletonProps) {
  return (
    <div className={`grid ${columnsClassName} gap-3 sm:gap-4 w-full`} aria-hidden="true">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="flex flex-col gap-2">
          <div
            className={`w-full ${aspectClassName} rounded-xl animate-pulse`}
            style={{ backgroundColor: 'var(--hint-color)' }}
          />
          <div
            className="h-3.5 w-3/4 rounded animate-pulse"
            style={{ backgroundColor: 'var(--hint-color)' }}
          />
        </div>
      ))}
    </div>
  );
}
