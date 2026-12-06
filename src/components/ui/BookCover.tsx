import { useEffect, useState } from 'react';
import { providerRegistry } from '../../providers/registry.ts';
import type { BookFormat, RemoteSourceRef } from '../../types/index.ts';

const PAPER_PALETTES = [
    { bg: '#2f5a4c', spine: '#203f35', ink: '#f4efe4' },
    { bg: '#5a4332', spine: '#423023', ink: '#f8f2e7' },
    { bg: '#3e4e5e', spine: '#2a3642', ink: '#f3f4f6' },
    { bg: '#6b4743', spine: '#4f322f', ink: '#faf1ef' },
    { bg: '#4e5438', spine: '#373c26', ink: '#f5f6eb' },
    { bg: '#4a4559', spine: '#343040', ink: '#f4f2f8' },
];

function pickPalette(seed: string) {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
        hash = (hash * 31 + seed.charCodeAt(i)) | 0;
    }
    return PAPER_PALETTES[Math.abs(hash) % PAPER_PALETTES.length];
}

export function BookCover({
    id,
    remoteRef,
    title,
    author,
    format,
    localCoverBlob,
    hasRemoteCover,
    updatedAt,
    compact = false,
    className = '',
}: {
    id: string;
    remoteRef?: Pick<RemoteSourceRef, 'sourceId' | 'remoteId'>;
    title: string;
    author?: string;
    format: BookFormat;
    localCoverBlob?: Blob;
    hasRemoteCover?: boolean;
    updatedAt?: number;
    compact?: boolean;
    className?: string;
}) {
    const remoteSourceId = remoteRef?.sourceId;
    const remoteBookId = remoteRef?.remoteId;
    const cacheKey = localCoverBlob
        ? `blob:${id}:${localCoverBlob.size}:${updatedAt ?? 0}`
        : hasRemoteCover && remoteSourceId && remoteBookId
          ? `remote:${remoteSourceId}:${remoteBookId}:${updatedAt ?? 0}`
          : '';

    const [loaded, setLoaded] = useState<{ key: string; url: string | null }>({
        key: '',
        url: null,
    });

    useEffect(() => {
        if (!cacheKey) return;
        let cancelled = false;
        let createdBlobUrl: string | null = null;

        if (localCoverBlob) {
            createdBlobUrl = URL.createObjectURL(localCoverBlob);
            const url = createdBlobUrl;
            queueMicrotask(() => {
                if (!cancelled) {
                    setLoaded({ key: cacheKey, url });
                }
            });
        } else if (hasRemoteCover && remoteSourceId && remoteBookId) {
            const provider = providerRegistry.get(remoteSourceId);
            if (provider) {
                void provider.loadCoverObjectUrl(remoteBookId, updatedAt ?? 0).then(url => {
                    if (!cancelled) {
                        setLoaded({ key: cacheKey, url });
                    }
                });
            }
        }

        return () => {
            cancelled = true;
            if (createdBlobUrl) {
                URL.revokeObjectURL(createdBlobUrl);
            }
        };
    }, [cacheKey, localCoverBlob, hasRemoteCover, remoteSourceId, remoteBookId, updatedAt]);

    const activeUrl = loaded.key === cacheKey ? loaded.url : null;
    const palette = pickPalette(id);

    if (activeUrl) {
        return (
            <div
                className={`relative aspect-[3/4] overflow-hidden ${compact ? 'rounded-lg' : 'rounded-xl'} border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-sm ${className}`}
            >
                <img
                    src={activeUrl}
                    alt={title}
                    className="w-full h-full object-cover"
                    loading="lazy"
                />
                <span
                    className={`absolute rounded-md bg-black/55 font-semibold uppercase tracking-wide text-white backdrop-blur-xs ${
                        compact
                            ? 'top-1 right-1 px-1 py-0.5 text-[8px] leading-none'
                            : 'top-2 right-2 px-1.5 py-0.5 text-[10px]'
                    }`}
                >
                    {format}
                </span>
            </div>
        );
    }

    return (
        <div
            className={`relative aspect-[3/4] overflow-hidden ${
                compact ? 'rounded-lg p-2' : 'rounded-xl p-3.5'
            } border border-black/10 shadow-sm flex flex-col justify-between select-none ${className}`}
            style={{ backgroundColor: palette.bg, color: palette.ink }}
        >
            <div
                className={`absolute inset-y-0 left-0 opacity-80 ${compact ? 'w-1.5' : 'w-2.5'}`}
                style={{ backgroundColor: palette.spine }}
            />
            <div className={`relative ${compact ? 'pl-1.5' : 'pl-2'} flex items-center justify-between gap-1`}>
                <span
                    className={`font-semibold uppercase tracking-widest opacity-80 ${
                        compact ? 'text-[8px]' : 'text-[10px]'
                    }`}
                >
                    {format}
                </span>
            </div>
            <div className={`relative ${compact ? 'pl-1.5 py-1' : 'pl-2 py-2'} my-auto`}>
                <div
                    className={`font-semibold leading-snug ${
                        compact ? 'text-[11px] line-clamp-3' : 'text-sm line-clamp-4'
                    }`}
                    style={{ fontFamily: 'var(--font-serif)' }}
                >
                    {title}
                </div>
            </div>
            <div
                className={`relative ${compact ? 'pl-1.5 text-[9px]' : 'pl-2 text-[11px]'} opacity-80 truncate`}
            >
                {author || 'OmniReader'}
            </div>
        </div>
    );
}
