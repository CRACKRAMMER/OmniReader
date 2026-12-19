import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useEffect, type ReactNode } from 'react';
import { IconClose } from './Icons.tsx';

export function Modal({
    open,
    onClose,
    title,
    children,
    maxWidthClass = 'max-w-lg',
    testId,
}: {
    open: boolean;
    onClose: () => void;
    title: string;
    children: ReactNode;
    maxWidthClass?: string;
    testId?: string;
}) {
    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, onClose]);

    if (!open) return null;

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 pt-[calc(0.75rem+var(--overlay-safe-top))] pb-[calc(0.75rem+var(--overlay-safe-bottom))] bg-[var(--bg-overlay)] backdrop-blur-[2px]"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            data-testid={testId}
            onClick={e => {
                if (e.target === e.currentTarget) onClose();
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
                        onClick={onClose}
                        aria-label="Close"
                        className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                    />
                </div>
                <div className="overflow-y-auto px-4 sm:px-5 py-4">{children}</div>
            </div>
        </div>
    );
}
