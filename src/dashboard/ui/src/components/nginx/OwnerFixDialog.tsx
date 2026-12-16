import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { ElevationCallout, type ElevationInfo } from '../ui/ElevationCallout';
import { InlineAlert } from '../ui/States';

export type OwnerFixKind = 'owner-fix' | 'startup-cleanup';

export interface OwnerFixDialogError {
  message: string;
  fix?: string | null;
  restored?: boolean | null;
}

const OWNER_FIX_TITLE =
  'Stop nginx for a few seconds and start it under the Easy DevOps service?';
const OWNER_FIX_BODY =
  'nginx is stopped for a few seconds while it is moved under the Easy DevOps service. Every site is down briefly, then nginx starts again under the service.';
const CLEANUP_BODY =
  'Startup entries that start nginx are moved to the backup folder or disabled. The file is moved to the backup folder, never deleted.';

/**
 * 1.4.11 Part B: the one confirmation before the nginx owner fix or the
 * startup-entry cleanup. Cancel is the focused default; nothing is sent until
 * the explicit confirm button. Busy keeps the dialog open while the request is
 * in flight.
 */
export function OwnerFixDialog({
  open,
  kind,
  busy = false,
  error = null,
  elevation = null,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  kind: OwnerFixKind;
  busy?: boolean;
  error?: OwnerFixDialogError | null;
  elevation?: ElevationInfo | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const isOwnerFix = kind === 'owner-fix';
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onCancel();
      }}
      title={isOwnerFix ? OWNER_FIX_TITLE : 'Clean up nginx startup entries?'}
      description={
        isOwnerFix
          ? 'Sites are down briefly while nginx is stopped and started again.'
          : 'Startup entries that start nginx are moved to the backup folder or disabled.'
      }
      size="sm"
      preventClose={busy}
      footer={
        <>
          <Button
            variant="ghost"
            disabled={busy}
            data-autofocus
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={busy}
            disabled={busy}
            onClick={onConfirm}
          >
            {isOwnerFix ? 'Fix owner' : 'Clean up startup entries'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-muted">
        {isOwnerFix ? (
          <p className="break-words">{OWNER_FIX_BODY}</p>
        ) : (
          <p className="break-words">{CLEANUP_BODY}</p>
        )}

        {elevation && <ElevationCallout info={elevation} />}

        {error && (
          <InlineAlert
            tone="danger"
            title={isOwnerFix ? 'The owner fix failed' : 'The startup cleanup failed'}
          >
            <p className="whitespace-pre-wrap break-words">{error.message}</p>
            {error.fix && (
              <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                <span className="font-medium">Fix:</span> {error.fix}
              </p>
            )}
            {error.restored === true && (
              <p className="mt-1.5 text-2xs text-faint">The previous state was restored.</p>
            )}
            {error.restored === false && (
              <p className="mt-1.5 text-2xs text-warn">
                The previous state could not be confirmed; check nginx before trying again.
              </p>
            )}
          </InlineAlert>
        )}
      </div>
    </Modal>
  );
}
