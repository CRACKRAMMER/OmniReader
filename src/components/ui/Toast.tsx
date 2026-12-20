import { useI18n } from '../../i18n/index.ts';
import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useStore } from '../../stores/createStore.ts';
import { dismissToast, toastStore } from '../../stores/toastStore.ts';
import { IconClose } from './Icons.tsx';

export function ToastViewport() {
    const { t } = useI18n();
    const { items } = useStore(toastStore);
    if (!items.length) return null;

    return (
        <div
            className="fixed bottom-16 md:bottom-5 right-4 left-4 sm:left-auto z-[90] flex flex-col gap-2 max-w-sm pointer-events-none pb-[var(--overlay-safe-bottom)]"
            aria-live="polite"
        >
            {items.map(item => {
                const borderColor =
                    item.tone === 'error'
                        ? 'border-[var(--danger)]'
                        : item.tone === 'success'
                          ? 'border-[var(--success)]'
                          : 'border-[var(--accent)]';

                return (
                    <div
                        key={item.id}
                        role="status"
                        className={`pointer-events-auto flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)] border ${borderColor} px-4 py-2.5 shadow-[var(--shadow-float)] text-sm text-[var(--text-primary)]`}
                    >
                        <span className="min-w-0 [overflow-wrap:anywhere] leading-snug">{item.message}</span>
                        <IconButton
                            iconOnly
                            icon={<IconClose size={14} />}
                            onClick={() => dismissToast(item.id)}
                            aria-label={t('common.close')}
                            className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                        />
                    </div>
                );
            })}
        </div>
    );
}
