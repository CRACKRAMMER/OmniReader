import { Button as IconButton } from '@crackrammer/prism-design-react';
import type { ReactNode } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useDialogLayer } from './useDialogLayer.ts';
import { IconClose } from './Icons.tsx';

export function Modal({
    open,
    onClose,
    title,
    children,
    maxWidthClass = 'max-w-lg',
    testId,
    busy = false,
}: {
    open: boolean;
    onClose: () => void;
    title: string;
    children: ReactNode;
    maxWidthClass?: string;
    testId?: string;
    busy?: boolean;
}) {
    const { t } = useI18n();
    const dismiss = () => {
        if (!busy) onClose();
    };
    const panel = useDialogLayer(open, dismiss);

    if (!open) return null;

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 pt-[calc(0.75rem+var(--overlay-safe-top))] pb-[calc(0.75rem+var(--overlay-safe-bottom))] bg-[var(--bg-overlay)] backdrop-blur-[2px]"
            ref={panel}
            tabIndex={-1}
            role="dialog"
            aria-busy={busy || undefined}
            aria-modal="true"
            aria-label={title}
            data-testid={testId}
            onClick={e => {
                if (e.target === e.currentTarget) dismiss();
            }}
        >
            <div
                className={`w-full ${maxWidthClass} max-h-[88vh] flex flex-col rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[var(--shadow-float)] overflow-hidden`}
            >
                <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3.5 sm:py-4 border-b border-[var(--border-subtle)]">
                    <h2 className="text-base font-semibold text-[var(--text-primary)] m-0 min-w-0 truncate">
                        {title}
                    </h2>
                    <IconButton
                        iconOnly
                        icon={<IconClose size={18} />}
                        onClick={dismiss}
                        disabled={busy}
                        aria-label={t('common.close')}
                        className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                    />
                </div>
                <div className="overflow-y-auto px-4 sm:px-5 py-4">{children}</div>
            </div>
        </div>
    );
}
