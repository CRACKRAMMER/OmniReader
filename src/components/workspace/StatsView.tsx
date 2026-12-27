import { Card, Segmented } from '@crackrammer/prism-design-react';
import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import { computeUnifiedBooks, libraryStore } from '../../stores/libraryStore.ts';
import { formatDurationCompact, hydrateReadingStats, statsStore } from '../../stores/statsStore.ts';
import { Badge } from '../ui/Badge.tsx';

export function StatsView({ onOpenBook }: { onOpenBook: (bookId: string) => void }) {
    const { t } = useI18n();
    const stats = useStore(statsStore);
    const lib = useStore(libraryStore);
    const [dayWindow, setDayWindow] = useState<'7' | '14'>(() =>
        typeof window !== 'undefined' && window.innerWidth < 640 ? '7' : '14',
    );
    const [selectedDateKey, setSelectedDateKey] = useState<string | null>(null);

    const visibleSeries = useMemo(
        () => (dayWindow === '7' ? stats.dailySeries.slice(-7) : stats.dailySeries),
        [dayWindow, stats.dailySeries],
    );
    const maxDaily = Math.max(60, ...visibleSeries.map(d => d.durationSec));
    const selectedPoint =
        visibleSeries.find(p => p.dateKey === selectedDateKey) ??
        visibleSeries[visibleSeries.length - 1] ??
        null;

    const existingBookIds = useMemo(
        () => new Set(computeUnifiedBooks(lib).map(b => b.id)),
        [lib],
    );

    useEffect(() => {
        void hydrateReadingStats();
    }, []);

    return (
        <div className="flex flex-col gap-6" data-testid="stats-view">
            <div className="flex items-center justify-between">
                <h1
                    className="text-2xl font-bold tracking-tight text-[var(--text-primary)] m-0"
                    style={{ fontFamily: 'var(--font-serif)' }}
                >
                    {t('stats.title')}
                </h1>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
                <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 shadow-[var(--shadow-card)]">
                    <div className="text-xs text-[var(--text-muted)]">{t('stats.today')}</div>
                    <div className="mt-1.5 text-2xl font-bold text-[var(--text-primary)]">
                        {formatDurationCompact(stats.todaySec)}
                    </div>
                </Card>
                <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 shadow-[var(--shadow-card)]">
                    <div className="text-xs text-[var(--text-muted)]">{t('stats.total')}</div>
                    <div className="mt-1.5 text-2xl font-bold text-[var(--text-primary)]">
                        {formatDurationCompact(stats.totalSec)}
                    </div>
                </Card>
                <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 shadow-[var(--shadow-card)]">
                    <div className="text-xs text-[var(--text-muted)]">{t('stats.streak')}</div>
                    <div className="mt-1.5 text-2xl font-bold text-[var(--accent)]">
                        {t('stats.daysUnit', { n: stats.streakDays })}
                    </div>
                </Card>
                <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 shadow-[var(--shadow-card)]">
                    <div className="text-xs text-[var(--text-muted)]">{t('stats.finished')}</div>
                    <div className="mt-1.5 text-2xl font-bold text-[var(--text-primary)]">
                        {stats.statusCounts.finished}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {t('stats.booksTotal', {
                            total: stats.statusCounts.totalBooks,
                            reading: stats.statusCounts.reading,
                        })}
                    </div>
                </Card>
            </div>

            <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 sm:p-5 shadow-[var(--shadow-card)]">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-sm font-semibold text-[var(--text-primary)] m-0">
                            {t('stats.chart14')}
                        </h2>
                        {selectedPoint ? (
                            <Badge tone="accent">
                                {selectedPoint.dateKey} · {formatDurationCompact(selectedPoint.durationSec)}
                            </Badge>
                        ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                        <Segmented<'7' | '14'>
                            aria-label={t('stats.chart14')}
                            value={dayWindow}
                            onChange={setDayWindow}
                            options={[
                                { value: '7', label: t('stats.days7') },
                                { value: '14', label: t('stats.days14') },
                            ]}
                        />
                    </div>
                </div>

                <div
                    className={`grid ${dayWindow === '7' ? 'grid-cols-7' : 'grid-cols-14'} gap-1 sm:gap-2 items-end h-44 pt-4`}
                >
                    {visibleSeries.map(point => {
                        const pct = Math.max(
                            point.durationSec > 0 ? 8 : 3,
                            Math.round((point.durationSec / maxDaily) * 100),
                        );
                        const isSelected = selectedPoint?.dateKey === point.dateKey;
                        return (
                            <button
                                key={point.dateKey}
                                type="button"
                                onClick={() => setSelectedDateKey(point.dateKey)}
                                aria-pressed={isSelected}
                                className="flex flex-col items-center justify-end h-full gap-1.5 group min-w-0 cursor-pointer bg-transparent border-0 p-0"
                                title={`${point.dateKey}: ${formatDurationCompact(point.durationSec)}`}
                            >
                                <span
                                    className={`text-[10px] text-[var(--text-muted)] transition-opacity tabular-nums truncate max-w-full ${
                                        isSelected
                                            ? 'opacity-100 font-medium text-[var(--accent)]'
                                            : 'opacity-0 group-hover:opacity-100'
                                    }`}
                                >
                                    {point.durationSec > 0
                                        ? formatDurationCompact(point.durationSec)
                                        : ''}
                                </span>
                                <div className="w-full flex-1 flex items-end">
                                    <div
                                        className={`w-full rounded-t-md transition-all ${
                                            point.durationSec > 0
                                                ? isSelected
                                                    ? 'bg-[var(--accent-hover)] ring-2 ring-[var(--accent)]/40'
                                                    : 'bg-[var(--accent)] group-hover:bg-[var(--accent-hover)]'
                                                : isSelected
                                                  ? 'bg-[var(--border-strong)]'
                                                  : 'bg-[var(--bg-elevated)]'
                                        }`}
                                        style={{ height: `${pct}%` }}
                                    />
                                </div>
                                <span
                                    className={`text-[9px] sm:text-[10px] tabular-nums truncate max-w-full ${
                                        isSelected
                                            ? 'text-[var(--text-primary)] font-semibold'
                                            : 'text-[var(--text-muted)]'
                                    }`}
                                >
                                    {point.label}
                                </span>
                            </button>
                        );
                    })}
                </div>
            </section>

            <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)]">
                <h2 className="text-sm font-semibold text-[var(--text-primary)] m-0 mb-3">
                    {t('stats.bookRanking')}
                </h2>
                {stats.bookBreakdown.length === 0 ? (
                    <p className="text-sm text-[var(--text-secondary)] m-0">
                        {t('stats.noSessions')}
                    </p>
                ) : (
                    <div className="flex flex-col divide-y divide-[var(--border-subtle)]">
                        {stats.bookBreakdown.map(entry => {
                            const exists = existingBookIds.has(entry.bookId);
                            return (
                                <button
                                    key={entry.bookId}
                                    type="button"
                                    disabled={!exists}
                                    onClick={() => exists && onOpenBook(entry.bookId)}
                                    className={`py-3 flex items-center justify-between gap-3 text-left px-2 rounded-lg transition-colors ${
                                        exists
                                            ? 'hover:bg-[var(--bg-elevated)]/60 cursor-pointer'
                                            : 'opacity-65 cursor-not-allowed'
                                    }`}
                                >
                                    <div className="min-w-0 flex-1">
                                        <span className="block text-sm font-medium text-[var(--text-primary)] truncate">
                                            {entry.title}
                                        </span>
                                        <span className="block text-xs text-[var(--text-muted)] truncate">
                                            {entry.author || entry.format.toUpperCase()} ·{' '}
                                            {Math.round(entry.percentage * 100)}%
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                        {!exists ? <Badge>{t('common.deletedBook')}</Badge> : null}
                                        <Badge tone="accent">
                                            {formatDurationCompact(entry.durationSec)}
                                        </Badge>
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                )}
            </section>
        </div>
    );
}
