import { Form, Textarea } from '@crackrammer/prism-design-react';
import { useState, type FormEvent } from 'react';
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
    const [color, setColor] = useState<HighlightColor | null>(initialColor ?? 'amber');
    const [note, setNote] = useState(initialNote);
    const [busy, setBusy] = useState(false);

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        setBusy(true);
        try {
            await onSave(color, note);
            onClose();
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal
            open
            onClose={onClose}
            title={t('reader.editAnnotation')}
            maxWidthClass="max-w-md"
            testId="annotation-modal"
        >
            <Form onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-4">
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

                {existing?.kind !== 'bookmark' ? (
                    <div className="flex items-center gap-2">
                        {COLORS.map(item => (
                            <button
                                key={item.key}
                                type="button"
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
                    autoFocus
                    value={note}
                    onChange={e => setNote(e.target.value)}
                    placeholder={t('notes.addOrEditNote')}
                    data-testid="annotation-note-input"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)] resize-none"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                    {existing && onDelete ? (
                        <Button
                            variant="danger"
                            size="sm"
                            disabled={busy}
                            onClick={async () => {
                                setBusy(true);
                                try {
                                    await onDelete();
                                    onClose();
                                } finally {
                                    setBusy(false);
                                }
                            }}
                            data-testid="annotation-delete-btn"
                        >
                            {t('reader.deleteAnnotation')}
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
