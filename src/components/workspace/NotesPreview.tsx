import { Markdown } from '@crackrammer/prism-design-markdown';
import '@crackrammer/prism-design-markdown/styles.css';
import { isTauriRuntime } from '../../providers/runtime.ts';
import { parseHttpUrl } from '../../utils/urlSafety.ts';
import './notesPreview.css';

function openNoteLink(href: string) {
    const url = parseHttpUrl(href);
    if (!url) return;
    if (isTauriRuntime()) {
        void import('@tauri-apps/api/core')
            .then(({ invoke }) => invoke('open_external_url', { url: url.href }))
            .catch(() => {});
    } else {
        window.open(url.href, '_blank', 'noopener,noreferrer');
    }
}

export default function NotesPreview({ text }: { text: string }) {
    return (
        <div onAuxClick={event => event.preventDefault()}>
            <Markdown
                className="notes-preview"
                readOnly
                height="min(55dvh, 32rem)"
                value={text}
                onLink={openNoteLink}
            />
        </div>
    );
}
