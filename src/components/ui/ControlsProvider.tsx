import { PrismProvider, type PrismConfig } from '@crackrammer/prism-design-react';
import type { ReactNode } from 'react';
import type { Locale, ThemeMode } from '../../types/index.ts';

// Keep the workspace paper palette in CSS so sepia and custom fonts follow the app.
const controlConfig: PrismConfig = {
    version: 1,
    variables: { radius: 8, height: 36, weight: 500 },
    components: { Button: { defaults: { effect: 'none' } } },
};

export function ControlsProvider({
    theme,
    locale,
    children,
}: {
    theme: ThemeMode;
    locale: Locale;
    children: ReactNode;
}) {
    return (
        <PrismProvider
            className="or-controls"
            config={controlConfig}
            mode={theme === 'dark' ? 'dark' : 'light'}
            locale={locale === 'en' ? 'en-US' : 'zh-CN'}
        >
            {children}
        </PrismProvider>
    );
}
