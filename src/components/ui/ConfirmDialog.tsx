import { useI18n } from '../../i18n/index.ts';
import { Button } from './Button.tsx';
import { Modal } from './Modal.tsx';

export function ConfirmDialog({
    open,
    title,
    message,
    confirmLabel,
    danger = true,
    busy = false,
    onCancel,
    onConfirm,
}: {
    open: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    danger?: boolean;
    busy?: boolean;
    onCancel: () => void;
    onConfirm: () => void | Promise<void>;
}) {
    const { t } = useI18n();

    return (
        <Modal open={open} onClose={onCancel} title={title} maxWidthClass="max-w-md" testId="confirm-dialog">
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed m-0 mb-5">
                {message}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2.5">
                <Button variant="secondary" onClick={onCancel} disabled={busy}>
                    {t('common.cancel')}
                </Button>
                <Button
                    variant={danger ? 'danger' : 'primary'}
                    onClick={() => void onConfirm()}
                    disabled={busy}
                    data-testid="confirm-dialog-submit"
                >
                    {confirmLabel ?? t('common.confirm')}
                </Button>
            </div>
        </Modal>
    );
}
