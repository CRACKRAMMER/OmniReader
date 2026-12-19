import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { Button } from '../ui/Button.tsx';
import { IconClose } from '../ui/Icons.tsx';

export interface LightboxImage {
    src: string;
    alt?: string;
}

const ZOOM_STEPS = [1, 1.75, 2.5] as const;

export function ImageLightbox({
    image,
    onClose,
}: {
    image: LightboxImage | null;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const [zoomIdx, setZoomIdx] = useState(0);

    useEffect(() => {
        if (!image) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [image, onClose]);

    if (!image) return null;

    const zoom = ZOOM_STEPS[zoomIdx];
    const handleCycleZoom = (e: React.MouseEvent) => {
        e.stopPropagation();
        setZoomIdx(idx => (idx + 1) % ZOOM_STEPS.length);
    };

    const handleClose = () => {
        setZoomIdx(0);
        onClose();
    };

    return (
        <div
            role="dialog"
            aria-modal="true"
            aria-label={image.alt || t('common.close')}
            data-testid="image-lightbox"
            onClick={handleClose}
            className="fixed inset-0 z-[75] bg-black/90 backdrop-blur-sm flex flex-col pt-[var(--overlay-safe-top)] pb-[var(--overlay-safe-bottom)] animate-fade-in"
        >
            {/* Top floating controls */}
            <div
                onClick={e => e.stopPropagation()}
                className="flex items-center justify-between gap-3 px-4 py-3 text-white/90 shrink-0"
            >
                <Button
                    variant="plain"
                    onClick={handleCycleZoom}
                    data-testid="image-lightbox-zoom"
                    className="px-3 py-1.5 rounded-full bg-white/12 hover:bg-white/20 text-xs font-mono tabular-nums cursor-pointer transition-colors"
                >
                    {Math.round(zoom * 100)}%
                </Button>
                <IconButton
                    iconOnly
                    icon={<IconClose size={18} />}
                    onClick={handleClose}
                    aria-label={t('common.close')}
                    data-testid="image-lightbox-close"
                    className="p-2 rounded-full bg-white/12 hover:bg-white/20 text-white cursor-pointer transition-colors"
                />
            </div>

            {/* Scrollable / zoomable image stage */}
            <div className="flex-1 min-h-0 overflow-auto flex p-4">
                <img
                    src={image.src}
                    alt={image.alt ?? ''}
                    onClick={handleCycleZoom}
                    data-testid="image-lightbox-img"
                    className="m-auto rounded-lg shadow-2xl select-none transition-transform duration-200 ease-out"
                    style={{
                        maxWidth: zoom === 1 ? '100%' : 'none',
                        maxHeight: zoom === 1 ? '100%' : 'none',
                        width: zoom === 1 ? 'auto' : `${Math.round(zoom * 100)}%`,
                        cursor: zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1] ? 'zoom-out' : 'zoom-in',
                        objectFit: 'contain',
                    }}
                />
            </div>

            {image.alt ? (
                <div
                    onClick={e => e.stopPropagation()}
                    className="px-5 py-2.5 text-center text-xs text-white/80 shrink-0 truncate"
                >
                    {image.alt}
                </div>
            ) : null}
        </div>
    );
}
