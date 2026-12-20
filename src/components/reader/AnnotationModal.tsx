import { Form, Textarea } from '@crackrammer/prism-design-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { pushToast } from '../../stores/toastStore.ts';
import { useI18n } from '../../i18n/index.ts';
import type { AnnotationRecord, HighlightColor } from '../../types/index.ts';
import { Button } from '../ui/Button.tsx';
import { Modal } from '../ui/Modal.tsx';

const COLORS: Array<{ key: HighlightColor; bg: string }> = [
    { key: 'amber', bg: 'var(--hl-amber-solid)' },
    { key: 'sage', bg: 'var(--hl-sage-solid)' },
    { key: 'rose', bg: 'var(--hl-rose-solid)' },
    { key: 'sky', bg: 'var(--hl-sky-solid)' },
];

export function AnnotationModal({
    open,
    quote,
    initialColor,
    initialNote,
    existing,
    onSave,
    onDelete,
    onClose,
}: {
    open: boolean;
    quote: string;
    initialColor: HighlightColor | null;
    initialNote: string;
    existing: AnnotationRecord | null;
    onSave: (color: HighlightColor | null, note: string) => Promise<void>;
    onDelete?: () => Promise<void>;
    onClose: () => void;
}) {
    if (!open) return null;
    return (
        <AnnotationModalBody
            key={existing?.id ?? quote}
            quote={quote}
            initialColor={initialColor}
            initialNote={initialNote}
            existing={existing}
            onSave={onSave}
            onDelete={onDelete}
            onClose={onClose}
        />
    );
}

function AnnotationModalBody({
    quote,
    initialColor,
    initialNote,
    existing,
    onSave,
    onDelete,
    onClose,
}: {
    quote: string;
    initialColor: HighlightColor | null;
    initialNote: string;
    existing: AnnotationRecord | null;
    onSave: (color: HighlightColor | null, note: string) => Promise<void>;
    onDelete?: () => Promise<void>;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const bookmark = existing?.kind === 'bookmark';
    const [color, setColor] = useState<HighlightColor | null>(bookmark ? initialColor : initialColor ?? 'amber');
    const [note, setNote] = useState(initialNote);
    const [busy, setBusy] = useState(false);

    // Let the modal capture the invoking control before moving focus into the editor.
    const noteRef = useRef<HTMLTextAreaElement>(null);
    useLayoutEffect(() => {
        noteRef.current?.focus({ preventScroll: true });
    }, []);

    const pending = useRef(false);
    const submit = async (action: () => Promise<void>) => {
        if (pending.current) return;
        pending.current = true;
        setBusy(true);
        try {
            await action();
            onClose();
        } catch (error) {
            pushToast(error instanceof Error ? error.message : t('common.actionFailed'), 'error');
        } finally {
            pending.current = false;
            setBusy(false);
        }
    };

    return (
        <Modal
            open
            busy={busy}
            onClose={onClose}
            title={t(bookmark ? 'reader.editBookmark' : 'reader.editAnnotation')}
            maxWidthClass="max-w-md"
            testId="annotation-modal"
        >
            <Form
                onSubmit={e => {
                    e.preventDefault();
                    void submit(() => onSave(color, note));
                }}
                className="flex flex-col gap-4"
            >
                {quote ? (
                    <blockquote
                        className="pl-3 border-l-3 text-sm text-[var(--text-primary)] leading-relaxed m-0 max-h-32 overflow-y-auto"
                        style={{
                            borderColor: color ? `var(--hl-${color}-solid)` : 'var(--accent)',
                            fontFamily: 'var(--font-serif)',
                        }}
                    >
                        {quote}
                    </blockquote>
                ) : null}

                {!bookmark ? (
                    <div className="flex items-center gap-2">
                        {COLORS.map(item => (
                            <button
                                key={item.key}
                                type="button"
                                disabled={busy}
                                aria-label={item.key}
                                onClick={() => setColor(item.key)}
                                className={`w-6 h-6 rounded-full cursor-pointer transition-transform ${
                                    color === item.key
                                        ? 'ring-2 ring-offset-2 ring-[var(--text-primary)] scale-110'
                                        : 'opacity-70 hover:opacity-100'
                                }`}
                                style={{ backgroundColor: item.bg }}
                            />
                        ))}
                    </div>
                ) : null}

                <Textarea
                    rows={4}
                    ref={noteRef}
                    readOnly={busy}
                    value={note}
                    onChange={e => setNote(e.target.value)}
                    placeholder={t(bookmark ? 'notes.bookmarkNotePlaceholder' : 'notes.addOrEditNote')}
                    data-testid="annotation-note-input"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)] resize-none"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                    {existing && onDelete ? (
                        <Button
                            variant="danger"
                            size="sm"
                            disabled={busy}
                            onClick={() => void submit(onDelete)}
                            data-testid="annotation-delete-btn"
                        >
                            {t(bookmark ? 'reader.deleteBookmark' : 'reader.deleteAnnotation')}
                        </Button>
                    ) : (
                        <span />
                    )}

                    <div className="flex items-center gap-2">
                        <Button variant="secondary" onClick={onClose} disabled={busy}>
                            {t('common.cancel')}
                        </Button>
                        <Button
                            type="submit"
                            variant="primary"
                            disabled={busy}
                            data-testid="annotation-save-btn"
                        >
                            {t('common.save')}
                        </Button>
                    </div>
                </div>
            </Form>
        </Modal>
    );
}
