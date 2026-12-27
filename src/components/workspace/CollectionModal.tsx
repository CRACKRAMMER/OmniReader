import { Form, Input, Textarea } from '@crackrammer/prism-design-react';
import { useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { createLibraryCollection, updateLibraryCollection } from '../../stores/libraryStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type { CollectionRecord } from '../../types/index.ts';
import { collectionFitsSync } from '../../utils/syncBatches.ts';
import { Button } from '../ui/Button.tsx';
import { Modal } from '../ui/Modal.tsx';

export function CollectionModal({
    open,
    editing,
    onClose,
}: {
    open: boolean;
    editing: CollectionRecord | null;
    onClose: () => void;
}) {
    const { t } = useI18n();
    if (!open) return null;

    return (
        <Modal
            open
            onClose={onClose}
            title={editing ? t('shelf.editCollection') : t('shelf.newCollection')}
            maxWidthClass="max-w-md"
            testId="collection-modal"
        >
            <CollectionModalForm
                key={editing?.id ?? 'new'}
                editing={editing}
                onClose={onClose}
            />
        </Modal>
    );
}

function CollectionModalForm({
    editing,
    onClose,
}: {
    editing: CollectionRecord | null;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const [name, setName] = useState(editing?.name ?? '');
    const [description, setDescription] = useState(editing?.description ?? '');
    const [busy, setBusy] = useState(false);

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        if (!name.trim()) return;
        setBusy(true);
        try {
            if (editing) {
                await updateLibraryCollection(editing.id, { name, description });
            } else {
                await createLibraryCollection(name, description);
            }
            onClose();
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Failed to save collection', 'error');
        } finally {
            setBusy(false);
        }
    };

    return (
        <Form onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-4">
            <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium text-[var(--text-secondary)]">
                    {t('shelf.collectionName')}
                </span>
                <Input
                    type="text"
                    required
                    maxLength={120}
                    value={name}
                    onChange={e => setName(e.target.value)}
                    data-testid="collection-name-input"
                    className="h-10 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
            </label>

            <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium text-[var(--text-secondary)]">
                    {t('shelf.collectionDesc')}
                </span>
                <Textarea
                    rows={3}
                    maxLength={500}
                    value={description}
                    onChange={e => setDescription(e.target.value)}
                    data-testid="collection-desc-input"
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)] resize-none"
                />
            </label>

            {!collectionFitsSync(name.trim(), description.trim()) ? (
                <p role="status" className="text-xs text-[var(--text-secondary)]">
                    {t('sync.collectionLimit')}
                </p>
            ) : null}

            <div className="flex items-center justify-end gap-2.5 pt-1">
                <Button variant="secondary" onClick={onClose} disabled={busy}>
                    {t('common.cancel')}
                </Button>
                <Button
                    type="submit"
                    variant="primary"
                    disabled={busy || !name.trim()}
                    data-testid="collection-save-btn"
                >
                    {t('common.save')}
                </Button>
            </div>
        </Form>
    );
}
