import React from 'react';
import { useLanguage } from '../context/LanguageContext';
import { useEscapeKey } from '../hooks/useEscapeKey';

interface TrailerModalProps {
  videoKey: string;
  title: string;
  onClose: () => void;
}

export const TrailerModal: React.FC<TrailerModalProps> = ({ videoKey, title, onClose }) => {
  const { t } = useLanguage();
  useEscapeKey(true, onClose);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 animate-fade-in">
      <div className="relative w-full max-w-4xl bg-gray-900 rounded-2xl overflow-hidden shadow-2xl border border-white/10 flex flex-col">
        {/* Modal Header */}
        <div className="flex justify-between items-center px-4 py-3 bg-gray-950 border-b border-white/10">
          <h3 className="font-bold text-white text-base md:text-lg truncate pr-4">
            🎬 {t('trailer')} — {title}
          </h3>
          <button
            onClick={onClose}
            className="p-1.5 rounded-full hover:bg-white/10 text-gray-400 hover:text-white transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Video Container */}
        <div className="relative w-full aspect-video bg-black">
          <iframe
            src={`https://www.youtube.com/embed/${videoKey}?autoplay=1&playsinline=1&rel=0&controls=1&fs=1${typeof window !== 'undefined' ? `&origin=${encodeURIComponent(window.location.origin)}` : ''}`}
            title={`Trailer for ${title}`}
            className="w-full h-full border-0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
            allowFullScreen
          />
        </div>
      </div>
    </div>
  );
};
