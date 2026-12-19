import { Card } from '@crackrammer/prism-design-react';
import { useEffect } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useStore } from '../../stores/createStore.ts';
import { formatDurationCompact, hydrateReadingStats, statsStore } from '../../stores/statsStore.ts';
import { Badge } from '../ui/Badge.tsx';

export function StatsView({ onOpenBook }: { onOpenBook: (bookId: string) => void }) {
    const { t } = useI18n();
    const stats = useStore(statsStore);
    const maxDaily = Math.max(60, ...stats.dailySeries.map(d => d.durationSec));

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

            <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)]">
                <div className="flex items-center justify-between mb-4">
                    <h2 className="text-sm font-semibold text-[var(--text-primary)] m-0">
                        {t('stats.chart14')}
                    </h2>
                    <span className="text-xs text-[var(--text-muted)]">
                        {formatDurationCompact(stats.totalSec)}
                    </span>
                </div>

                <div className="grid grid-cols-14 gap-1 sm:gap-2.5 items-end h-44 pt-4">
                    {stats.dailySeries.map(point => {
                        const pct = Math.max(
                            point.durationSec > 0 ? 8 : 3,
                            Math.round((point.durationSec / maxDaily) * 100),
                        );
                        return (
                            <div
                                key={point.dateKey}
                                className="flex flex-col items-center justify-end h-full gap-1.5 group min-w-0"
                                title={`${point.dateKey}: ${formatDurationCompact(point.durationSec)}`}
                            >
                                <span className="text-[10px] text-[var(--text-muted)] opacity-0 group-hover:opacity-100 transition-opacity tabular-nums truncate max-w-full">
                                    {point.durationSec > 0
                                        ? formatDurationCompact(point.durationSec)
                                        : ''}
                                </span>
                                <div className="w-full flex-1 flex items-end">
                                    <div
                                        className={`w-full rounded-t-md transition-all ${
                                            point.durationSec > 0
                                                ? 'bg-[var(--accent)] group-hover:bg-[var(--accent-hover)]'
                                                : 'bg-[var(--bg-elevated)]'
                                        }`}
                                        style={{ height: `${pct}%` }}
                                    />
                                </div>
                                <span className="text-[9px] sm:text-[10px] text-[var(--text-muted)] tabular-nums truncate max-w-full">
                                    {point.label}
                                </span>
                            </div>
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
                        {stats.bookBreakdown.map(entry => (
                            <button
                                key={entry.bookId}
                                type="button"
                                onClick={() => onOpenBook(entry.bookId)}
                                className="py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--bg-elevated)]/60 px-2 rounded-lg transition-colors cursor-pointer"
                            >
                                <div className="min-w-0">
                                    <div className="text-sm font-medium text-[var(--text-primary)] truncate">
                                        {entry.title}
                                    </div>
                                    <div className="text-xs text-[var(--text-muted)] truncate">
                                        {entry.author || entry.format.toUpperCase()} ·{' '}
                                        {Math.round(entry.percentage * 100)}%
                                    </div>
                                </div>
                                <Badge tone="accent" className="shrink-0">
                                    {formatDurationCompact(entry.durationSec)}
                                </Badge>
                            </button>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
}
