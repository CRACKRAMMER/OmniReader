export interface SegmentOption<T extends string> {
    value: T;
    label: string;
}

export function SegmentedControl<T extends string>({
    options,
    value,
    onChange,
    ariaLabel,
    className = '',
}: {
    options: SegmentOption<T>[];
    value: T;
    onChange: (value: T) => void;
    ariaLabel?: string;
    className?: string;
}) {
    return (
        <div
            role="radiogroup"
            aria-label={ariaLabel}
            className={`inline-flex max-w-full items-stretch gap-0.5 rounded-xl bg-[var(--bg-elevated)] p-1 border border-[var(--border-subtle)] ${className}`}
        >
            {options.map(opt => {
                const active = opt.value === value;
                return (
                    <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => onChange(opt.value)}
                        className={`flex-1 min-w-0 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-medium leading-tight text-center transition-all cursor-pointer break-words ${
                            active
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}
