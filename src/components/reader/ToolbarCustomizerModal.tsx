import { Button as IconButton, Checkbox } from '@crackrammer/prism-design-react';
import { useI18n, type I18nKey } from '../../i18n/index.ts';
import type { ReaderToolActionId, ReaderToolbarPrefs } from '../../types/index.ts';
import {
    ALL_READER_TOOL_ACTIONS,
    DEFAULT_READER_TOOLBAR_CONFIG,
    MANDATORY_TOOLBAR_ACTION,
    normalizeToolbarConfig,
    reorderToolbarItem,
    setToolbarActionPlacement,
} from '../../utils/readerThemes.ts';
import { Button } from '../ui/Button.tsx';
import { IconArrowDown, IconArrowUp } from '../ui/Icons.tsx';

const ACTION_LABELS: Record<ReaderToolActionId, I18nKey> = {
    bookmark: 'reader.addBookmark',
    search: 'reader.search',
    toc: 'reader.toc',
    notes: 'reader.notesShort',
    tts: 'reader.ttsShort',
    settings: 'reader.settingsShort',
    layout: 'reader.layoutShort',
    theme: 'reader.themeShort',
    brightness: 'reader.brightness',
    eyeCare: 'reader.eyeCare',
    pageMode: 'reader.pageMode',
    toolbar: 'reader.toolbarShort',
    shortcuts: 'reader.shortcuts',
};

export function ReaderToolbarCustomizer({
    config,
    onChange,
}: {
    config: ReaderToolbarPrefs;
    onChange: (next: ReaderToolbarPrefs) => void;
}) {
    const { t } = useI18n();
    const safeConfig = normalizeToolbarConfig(config);
    const hiddenActions = ALL_READER_TOOL_ACTIONS.filter(
        a => !safeConfig.top.includes(a) && !safeConfig.bottom.includes(a),
    );

    const renderZone = (zone: 'top' | 'bottom', title: string, items: ReaderToolActionId[]) => (
        <div
            data-testid={`toolbar-zone-${zone}`}
            className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3"
        >
            <div className="text-xs font-semibold text-[var(--text-primary)]">{title}</div>
            {items.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)] py-1">{t('common.none')}</div>
            ) : (
                items.map((action, idx) => {
                    const isMandatory = action === MANDATORY_TOOLBAR_ACTION;
                    return (
                        <div
                            key={action}
                            data-testid={`toolbar-item-${zone}-${action}`}
                            className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs"
                        >
                            <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-medium text-[var(--text-primary)] truncate">
                                    {t(ACTION_LABELS[action])}
                                </span>
                                {isMandatory ? (
                                    <span
                                        data-testid={`toolbar-pinned-${action}`}
                                        className="px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent)] text-[10px] font-medium shrink-0"
                                    >
                                        {t('reader.toolbarPinned')}
                                    </span>
                                ) : null}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                                <IconButton
                                    iconOnly
                                    icon={<IconArrowUp size={13} />}
                                    disabled={idx === 0}
                                    aria-label="Move up"
                                    data-testid={`toolbar-up-${action}`}
                                    onClick={() =>
                                        onChange(reorderToolbarItem(safeConfig, zone, action, -1))
                                    }
                                    className="p-1 rounded text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-30 cursor-pointer"
                                />
                                <IconButton
                                    iconOnly
                                    icon={<IconArrowDown size={13} />}
                                    disabled={idx === items.length - 1}
                                    aria-label="Move down"
                                    data-testid={`toolbar-down-${action}`}
                                    onClick={() =>
                                        onChange(reorderToolbarItem(safeConfig, zone, action, 1))
                                    }
                                    className="p-1 rounded text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-30 cursor-pointer"
                                />
                                <Button
                                    variant="plain"
                                    data-testid={`toolbar-move-${action}`}
                                    onClick={() =>
                                        onChange(
                                            setToolbarActionPlacement(
                                                safeConfig,
                                                action,
                                                zone === 'top' ? 'bottom' : 'top',
                                            ),
                                        )
                                    }
                                    className="px-1.5 py-0.5 rounded text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer"
                                >
                                    {zone === 'top'
                                        ? t('reader.toolbarMoveBottom')
                                        : t('reader.toolbarMoveTop')}
                                </Button>
                                {!isMandatory ? (
                                    <Button
                                        variant="plain"
                                        data-testid={`toolbar-hide-${action}`}
                                        onClick={() =>
                                            onChange(
                                                setToolbarActionPlacement(
                                                    safeConfig,
                                                    action,
                                                    'hidden',
                                                ),
                                            )
                                        }
                                        className="px-1.5 py-0.5 rounded text-[11px] text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                                    >
                                        {t('reader.toolbarHide')}
                                    </Button>
                                ) : null}
                            </div>
                        </div>
                    );
                })
            )}
        </div>
    );

    return (
        <div className="flex flex-col gap-3" data-testid="reader-toolbar-customizer">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-[var(--text-muted)] m-0 leading-relaxed flex-1 min-w-[160px]">
                    {t('reader.toolbarDesc')}
                </p>
                <Button
                    size="sm"
                    variant="ghost"
                    data-testid="toolbar-reset-btn"
                    onClick={() =>
                        onChange({
                            top: [...DEFAULT_READER_TOOLBAR_CONFIG.top],
                            bottom: [...DEFAULT_READER_TOOLBAR_CONFIG.bottom],
                            showProgressBar: true,
                        })
                    }
                >
                    {t('reader.toolbarReset')}
                </Button>
            </div>

            <label className="flex items-start justify-between gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] px-3 py-2.5 cursor-pointer">
                <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-[var(--text-primary)]">
                        {t('reader.toolbarProgressBar')}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                        {t('reader.toolbarProgressBarHint')}
                    </div>
                </div>
                <Checkbox
                    nativeAppearance
                    wrapLabel={false}
                    checked={safeConfig.showProgressBar !== false}
                    data-testid="toggle-toolbar-progress-bar"
                    onChange={e =>
                        onChange({
                            ...safeConfig,
                            showProgressBar: e.target.checked,
                        })
                    }
                    className="mt-0.5 accent-[var(--accent)] w-4 h-4 shrink-0 cursor-pointer"
                />
            </label>

            {renderZone('top', t('reader.toolbarTop'), safeConfig.top)}
            {renderZone('bottom', t('reader.toolbarBottom'), safeConfig.bottom)}

            <div
                data-testid="toolbar-zone-hidden"
                className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3"
            >
                <div className="text-xs font-semibold text-[var(--text-secondary)]">
                    {t('reader.toolbarHidden')}
                </div>
                {hiddenActions.length === 0 ? (
                    <div className="text-[11px] text-[var(--text-muted)] py-1">
                        {t('common.none')}
                    </div>
                ) : (
                    hiddenActions.map(action => (
                        <div
                            key={action}
                            data-testid={`toolbar-item-hidden-${action}`}
                            className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-surface)]/60 border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs"
                        >
                            <span className="text-[var(--text-secondary)]">
                                {t(ACTION_LABELS[action])}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                                <Button
                                    variant="plain"
                                    data-testid={`toolbar-add-top-${action}`}
                                    onClick={() =>
                                        onChange(setToolbarActionPlacement(safeConfig, action, 'top'))
                                    }
                                    className="px-2 py-0.5 rounded text-[11px] bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer"
                                >
                                    + {t('reader.toolbarMoveTop')}
                                </Button>
                                <Button
                                    variant="plain"
                                    data-testid={`toolbar-add-bottom-${action}`}
                                    onClick={() =>
                                        onChange(
                                            setToolbarActionPlacement(safeConfig, action, 'bottom'),
                                        )
                                    }
                                    className="px-2 py-0.5 rounded text-[11px] bg-[var(--accent-soft)] text-[var(--accent)] cursor-pointer"
                                >
                                    + {t('reader.toolbarMoveBottom')}
                                </Button>
                            </div>
                        </div>
                    ))
                )}
            </div>
        </div>
    );
}
