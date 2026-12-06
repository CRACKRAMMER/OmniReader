import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { isTauriRuntime } from './providers/runtime.ts';
import './styles/theme.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <App />
    </React.StrictMode>,
);

if (
    import.meta.env.PROD &&
    !isTauriRuntime() &&
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    (window.location.protocol === 'https:' ||
        window.location.hostname === 'localhost' ||
        window.location.hostname === '127.0.0.1')
) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {
            // Non-fatal: app works fine without service worker registration
        });
    });
}
