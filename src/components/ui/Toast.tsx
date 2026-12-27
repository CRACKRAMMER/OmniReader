import { useI18n } from '../../i18n/index.ts';
import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useStore } from '../../stores/createStore.ts';
import { dismissToast, toastStore } from '../../stores/toastStore.ts';
import { IconClose } from './Icons.tsx';

export function ToastViewport() {
    const { t } = useI18n();
    const items = useStore(toastStore, s => s.items);

    return (
        <div
            className="fixed bottom-16 md:bottom-5 right-4 left-4 sm:left-auto z-[90] flex flex-col gap-2 max-w-sm pointer-events-none pb-[var(--overlay-safe-bottom)]"
            aria-live="polite"
            aria-relevant="additions text"
        >
            {items.map(item => {
                const isError = item.tone === 'error';
                const borderColor = isError
                    ? 'border-[var(--danger)]'
                    : item.tone === 'success'
                      ? 'border-[var(--success)]'
                      : 'border-[var(--accent)]';

                return (
                    <div
                        key={item.id}
                        role={isError ? 'alert' : 'status'}
                        aria-live={isError ? 'assertive' : 'polite'}
                        data-testid={`toast-${item.tone}`}
                        className={`pointer-events-auto flex items-center justify-between gap-2.5 rounded-xl bg-[var(--bg-surface)] border ${borderColor} px-4 py-2.5 shadow-[var(--shadow-float)] text-sm text-[var(--text-primary)]`}
                    >
                        <span className="min-w-0 flex-1 [overflow-wrap:anywhere] leading-snug">
                            {item.message}
                        </span>
                        {item.action ? (
                            <button
                                type="button"
                                data-testid="toast-action-btn"
                                onClick={() => {
                                    const fn = item.action?.onClick;
                                    dismissToast(item.id);
                                    void fn?.();
                                }}
                                className="px-2.5 py-1 rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent)] hover:text-[var(--accent-fg)] text-xs font-semibold cursor-pointer shrink-0 transition-colors"
                            >
                                {item.action.label}
                            </button>
                        ) : null}
                        <IconButton
                            iconOnly
                            icon={<IconClose size={14} />}
                            onClick={() => dismissToast(item.id)}
                            aria-label={t('common.close')}
                            className="p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                        />
                    </div>
                );
            })}
        </div>
    );
}
