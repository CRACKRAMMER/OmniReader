import { Button as PrismButton } from '@crackrammer/prism-design-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'plain';
type Size = 'sm' | 'md';

export function Button({
    variant = 'secondary',
    size = 'md',
    ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'color'> & {
    variant?: Variant;
    size?: Size;
    children: ReactNode;
}) {
    if (variant === 'plain') return <PrismButton {...rest} />;

    return (
        <PrismButton
            {...rest}
            data-or-button=""
            size={size === 'sm' ? 'small' : 'medium'}
            preset={variant === 'ghost' ? undefined : variant}
            variant={variant === 'ghost' ? 'text' : undefined}
        />
    );
}
