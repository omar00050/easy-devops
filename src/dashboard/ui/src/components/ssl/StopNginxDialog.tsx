import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';

export interface StopNginxRequest {
  reason: string;
  fix?: string | null;
  /** Extra context, e.g. that a retry re-runs every still-expiring domain. */
  note?: string | null;
}

/**
 * The one confirmation before an HTTP-01 challenge may stop nginx briefly.
 * Cancel is focused by default, Escape and the overlay cancel, and the
 * `onConfirm` handler is the only caller that retries with `allowStop: true`.
 */
export function StopNginxDialog({
  request,
  busy = false,
  onCancel,
  onConfirm,
}: {
  request: StopNginxRequest | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open={request !== null}
      onClose={() => {
        if (!busy) onCancel();
      }}
      title="Stop nginx for a few seconds?"
      description="The standalone HTTP-01 challenge needs port 80, so nginx is stopped briefly and started again afterwards."
      size="sm"
      preventClose={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy} data-autofocus>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={busy} disabled={busy}>
            Stop nginx and retry
          </Button>
        </>
      }
    >
      {request && (
        <div className="space-y-3">
          <p className="text-sm text-muted">{request.reason}</p>
          {request.fix && (
            <p className="break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
              <span className="font-medium">Fix:</span> {request.fix}
            </p>
          )}
          {request.note && <p className="text-xs text-muted">{request.note}</p>}
          <p className="text-xs text-faint">
            Confirming stops nginx for a few seconds while the challenge is answered. Cancel keeps
            nginx running and sends no stop permission.
          </p>
        </div>
      )}
    </Modal>
  );
}
