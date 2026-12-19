import { Tag } from '@crackrammer/prism-design-react';
import type { ReactNode } from 'react';

type Tone = 'neutral' | 'accent' | 'success' | 'danger';

export function Badge({
    tone = 'neutral',
    children,
    className = '',
}: {
    tone?: Tone;
    children: ReactNode;
    className?: string;
}) {
    const toneClass: Record<Tone, string> = {
        neutral: 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
        accent: 'bg-[var(--accent-soft)] text-[var(--accent)] border-transparent',
        success: 'bg-[var(--success-soft)] text-[var(--success)] border-transparent',
        danger: 'bg-[var(--danger-soft)] text-[var(--danger)] border-transparent',
    };

    return (
        <Tag
            className={`inline-flex items-center gap-1 max-w-full rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight ${toneClass[tone]} ${className}`}
        >
            {children}
        </Tag>
    );
}
