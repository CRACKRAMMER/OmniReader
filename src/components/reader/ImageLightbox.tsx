import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { Button } from '../ui/Button.tsx';
import { IconClose } from '../ui/Icons.tsx';
import { useDialogLayer } from '../ui/useDialogLayer.ts';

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

    const stage = useRef<HTMLDivElement>(null);
    const picture = useRef<HTMLImageElement>(null);
    const [fitWidth, setFitWidth] = useState(0);
    const measure = useCallback(() => {
        const img = picture.current;
        const box = stage.current;
        if (!img || !box || !img.naturalWidth || !img.naturalHeight) {
            setFitWidth(0);
            return;
        }
        setFitWidth(Math.min(img.naturalWidth, box.clientWidth, box.clientHeight * img.naturalWidth / img.naturalHeight));
    }, []);

    useLayoutEffect(() => {
        if (!stage.current) return;
        const observer = new ResizeObserver(measure);
        observer.observe(stage.current);
        return () => observer.disconnect();
    }, [image, measure]);

    const handleClose = useCallback(() => {
        setZoomIdx(0);
        onClose();
    }, [onClose]);

    const dialog = useDialogLayer(Boolean(image), handleClose);

    useEffect(() => {
        if (!image) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                setZoomIdx(idx => Math.min(ZOOM_STEPS.length - 1, idx + 1));
            } else if (e.key === '-' || e.key === '_') {
                e.preventDefault();
                setZoomIdx(idx => Math.max(0, idx - 1));
            } else if (e.key === '0') {
                e.preventDefault();
                setZoomIdx(0);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [image]);

    if (!image) return null;

    const zoom = ZOOM_STEPS[zoomIdx];
    const handleCycleZoom = (e: React.MouseEvent) => {
        e.stopPropagation();
        setZoomIdx(idx => (idx + 1) % ZOOM_STEPS.length);
    };

    return (
        <div
            ref={dialog}
            tabIndex={-1}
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
            <div className="flex-1 min-h-0 m-4 relative" ref={stage}>
                <div className="absolute inset-0 overflow-auto flex">
                    <img
                        ref={picture}
                        key={image.src}
                        onLoad={measure}
                        src={image.src}
                        alt={image.alt ?? ''}
                        onClick={handleCycleZoom}
                        data-testid="image-lightbox-img"
                        className="m-auto shrink-0 rounded-lg shadow-2xl select-none"
                        style={{
                            maxWidth: fitWidth ? 'none' : '100%',
                            maxHeight: fitWidth ? 'none' : '100%',
                            width: fitWidth ? fitWidth * zoom : 'auto',
                            cursor: zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1] ? 'zoom-out' : 'zoom-in',
                            objectFit: 'contain',
                        }}
                    />
                </div>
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
