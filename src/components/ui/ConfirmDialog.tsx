import { useRef, useState } from 'react';
import { pushToast } from '../../stores/toastStore.ts';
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

    const inFlight = useRef(false);
    const [pending, setPending] = useState(false);
    const locked = busy || pending;
    const cancel = () => {
        if (!busy && !inFlight.current) onCancel();
    };
    const submit = async () => {
        if (busy || inFlight.current) return;
        inFlight.current = true;
        setPending(true);
        try {
            await onConfirm();
        } catch (err) {
            pushToast(err instanceof Error ? err.message : t('common.actionFailed'), 'error');
        } finally {
            inFlight.current = false;
            setPending(false);
        }
    };

    return (
        <Modal
            open={open}
            onClose={cancel}
            busy={locked}
            title={title}
            maxWidthClass="max-w-md"
            testId="confirm-dialog"
        >
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed m-0 mb-5">
                {message}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2.5">
                <Button variant="secondary" onClick={cancel} disabled={locked}>
                    {t('common.cancel')}
                </Button>
                <Button
                    variant={danger ? 'danger' : 'primary'}
                    onClick={() => void submit()}
                    disabled={locked}
                    data-testid="confirm-dialog-submit"
                >
                    {confirmLabel ?? t('common.confirm')}
                </Button>
            </div>
        </Modal>
    );
}
