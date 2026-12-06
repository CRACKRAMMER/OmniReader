import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md';

export function Button({
    variant = 'secondary',
    size = 'md',
    className = '',
    children,
    type = 'button',
    ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: Variant;
    size?: Size;
    children: ReactNode;
}) {
    const sizeCls =
        size === 'sm'
            ? 'min-h-8 px-3 py-1.5 text-xs gap-1.5'
            : 'min-h-9 px-3.5 py-2 text-sm gap-2';
    const variantStyles: Record<Variant, string> = {
        primary:
            'bg-[var(--accent)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] border border-transparent shadow-sm',
        secondary:
            'bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] border border-[var(--border-subtle)]',
        ghost:
            'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] border border-transparent',
        danger:
            'bg-[var(--danger-soft)] text-[var(--danger)] hover:brightness-95 border border-transparent',
    };

    return (
        <button
            type={type}
            className={`inline-flex items-center justify-center shrink-0 max-w-full rounded-lg font-medium leading-snug text-center transition-colors disabled:opacity-45 disabled:pointer-events-none cursor-pointer ${sizeCls} ${variantStyles[variant]} ${className}`}
            {...rest}
        >
            {children}
        </button>
    );
}
