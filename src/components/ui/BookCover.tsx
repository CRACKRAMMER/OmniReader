import { useCallback, useEffect, useState } from 'react';
import { providerRegistry } from '../../providers/registry.ts';
import type { BookFormat, RemoteSourceRef } from '../../types/index.ts';
import {
    evictLocalCoverUrlByKey,
    localCoverUrlCache,
    releaseLocalCoverUrl,
    resolveLocalCoverUrl,
    retainLocalCoverUrl,
} from './coverUrlCache.ts';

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
    hasLocalCover,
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
    hasLocalCover?: boolean;
    hasRemoteCover?: boolean;
    updatedAt?: number;
    compact?: boolean;
    className?: string;
}) {
    const remoteSourceId = remoteRef?.sourceId;
    const remoteBookId = remoteRef?.remoteId;
    const isLocalSource = Boolean(localCoverBlob || hasLocalCover);
    const cacheKey = localCoverBlob
        ? `blob:${id}:${localCoverBlob.size}:${updatedAt ?? 0}`
        : hasLocalCover
          ? `idb:${id}:${updatedAt ?? 0}`
          : hasRemoteCover && remoteSourceId && remoteBookId
            ? `remote:${remoteSourceId}:${remoteBookId}:${updatedAt ?? 0}`
            : '';

    const immediateCached = isLocalSource && cacheKey ? (localCoverUrlCache.get(cacheKey) ?? null) : null;
    const [loaded, setLoaded] = useState<{ key: string; url: string | null }>(() => ({
        key: immediateCached ? cacheKey : '',
        url: immediateCached,
    }));
    const [retryKey, setRetryKey] = useState('');
    const retrying = retryKey === cacheKey;
    const remoteProvider = remoteSourceId ? providerRegistry.get(remoteSourceId) : undefined;
    const [failedKey, setFailedKey] = useState<string>('');

    useEffect(() => {
        if (!cacheKey) return;
        let cancelled = false;
        let retainedLocalKey = '';

        if (isLocalSource) {
            retainLocalCoverUrl(cacheKey);
            retainedLocalKey = cacheKey;
            const hit = localCoverUrlCache.get(cacheKey);
            if (hit) {
                queueMicrotask(() => {
                    if (!cancelled) setLoaded({ key: cacheKey, url: hit });
                });
            } else {
                void resolveLocalCoverUrl(cacheKey, id, localCoverBlob).then(url => {
                    if (!cancelled) {
                        setLoaded({ key: cacheKey, url });
                    }
                });
            }
        } else if (hasRemoteCover && remoteSourceId && remoteBookId) {
            const provider = remoteProvider;
            if (provider) {
                provider.retainCover?.(remoteBookId);
                void provider.loadCoverObjectUrl(remoteBookId, updatedAt ?? 0).then(url => {
                    if (!cancelled) {
                        setLoaded({ key: cacheKey, url });
                    }
                });
            }
        }

        return () => {
            cancelled = true;
            if (retainedLocalKey) {
                releaseLocalCoverUrl(retainedLocalKey);
            }
            if (!isLocalSource && remoteBookId) remoteProvider?.releaseCover?.(remoteBookId);
        };
    }, [
        cacheKey,
        id,
        isLocalSource,
        localCoverBlob,
        hasRemoteCover,
        remoteSourceId,
        remoteBookId,
        updatedAt,
        remoteProvider,
        retrying,
    ]);

    const handleImageError = useCallback(() => {
        if (!cacheKey) return;
        if (isLocalSource) {
            evictLocalCoverUrlByKey(cacheKey);
        } else if (remoteSourceId && remoteBookId) {
            remoteProvider?.evictCover?.(remoteBookId);
        }
        setLoaded({ key: cacheKey, url: null });
        if (!retrying) {
            setRetryKey(cacheKey);
        } else {
            setFailedKey(cacheKey);
        }
    }, [cacheKey, isLocalSource, remoteSourceId, remoteBookId, remoteProvider, retrying]);

    const activeUrl =
        failedKey === cacheKey
            ? null
            : immediateCached ?? (loaded.key === cacheKey ? loaded.url : null);
    const palette = pickPalette(id);

    if (activeUrl) {
        return (
            <div
                className={`relative aspect-[3/4] overflow-hidden ${compact ? 'rounded-lg' : 'rounded-xl'} border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-sm ${className}`}
            >
                <img
                    src={activeUrl}
                    alt={title}
                    onError={handleImageError}
                    className="w-full h-full object-cover"
                    loading="lazy"
                    decoding="async"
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
