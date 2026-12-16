import { useState } from 'react';
import { FileDiff, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { DomainConfigStatus } from '../../lib/types';
import { useConfirm, useResource } from '../../hooks/useResource';
import { Button } from '../ui/Button';
import { DiffBlock } from '../ui/DiffBlock';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { Modal } from '../ui/Modal';
import { ErrorState, InlineAlert, Skeleton } from '../ui/States';
import { useToast } from '../ui/Toast';

const CONFIG_MISMATCH_TEXT = "The nginx file does not match this domain's settings";

interface RewriteOutcome {
  tone: 'success' | 'danger' | 'warning' | 'info';
  title: string;
  message: string;
  fix?: string | null;
  restored?: boolean | null;
  pending?: boolean;
}

function rewriteFailure(error: unknown): RewriteOutcome {
  if (error instanceof ApiError) {
    const payload = error.payload;
    const code = error.code ?? (typeof payload.code === 'string' ? payload.code : null);
    const detail =
      typeof payload.details === 'string'
        ? payload.details
        : typeof payload.detail === 'string'
          ? payload.detail
          : typeof payload.output === 'string'
            ? payload.output
            : null;
    const message =
      typeof payload.message === 'string' && payload.message
        ? payload.message
        : typeof payload.error === 'string' && payload.error
          ? payload.error
          : error.message;
    if (code === 'nginx_test_failed' || message === 'nginx -t failed' || payload.error === 'nginx -t failed') {
      return {
        tone: 'danger',
        title: 'nginx -t failed',
        message: detail ?? message,
        fix: typeof payload.fix === 'string' ? payload.fix : null,
        restored: typeof payload.restored === 'boolean' ? payload.restored : true,
      };
    }
    if (code === 'reload_failed') {
      return {
        tone: 'danger',
        title: 'Saved, but nginx did not reload',
        message: message,
        fix: typeof payload.fix === 'string' ? payload.fix : null,
        restored: typeof payload.restored === 'boolean' ? payload.restored : null,
        pending: true,
      };
    }
    return {
      tone: 'danger',
      title: 'Could not rewrite the nginx config',
      message: typeof payload.error === 'string' && payload.error ? payload.error : message,
      fix: typeof payload.fix === 'string' ? payload.fix : null,
      restored: typeof payload.restored === 'boolean' ? payload.restored : null,
    };
  }
  return {
    tone: 'danger',
    title: 'Could not rewrite the nginx config',
    message: error instanceof Error ? error.message : 'The rewrite failed.',
    restored: null,
  };
}

/**
 * D.4 (1.4.11): shows GET /api/domains/:name/config-status (the unified diff
 * between the domain's settings and the real nginx file) and rewrites the file
 * from settings through POST /api/domains/:name/rewrite-config. A hand-edited
 * file asks before overwriting with { overwrite: true }, noting the manual
 * version is backed up first. Results show Applied, the exact reload/test
 * error with pending/restored state, or the stopped-nginx message — never
 * "saved" alone when nginx did not take it.
 */
export function ConfigMismatchDialog({
  domain,
  onClose,
  onRewritten,
}: {
  domain: string | null;
  onClose: () => void;
  onRewritten?: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const open = domain !== null;
  const resource = useResource<DomainConfigStatus>(
    (signal) => api.domains.configStatus(domain ?? '', signal),
    [domain, open],
    { enabled: open && Boolean(domain) }
  );
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<RewriteOutcome | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);

  const rewrite = async (overwrite: boolean) => {
    if (!domain || busy) return;
    setBusy(true);
    setOutcome(null);
    setElevation(null);
    try {
      const result = await api.domains.rewriteConfig(domain, overwrite);
      const reloadFailed =
        result.ok === false ||
        result.code === 'reload_failed' ||
        (result.saved === true &&
          result.applied === false &&
          result.pendingApply?.reason === 'reload_failed');
      if (reloadFailed) {
        setOutcome({
          tone: 'danger',
          title: 'Saved, but nginx did not reload',
          message:
            (typeof result.error === 'string' && result.error) ||
            'nginx -t passed but nginx could not reload the rewritten config.',
          fix: typeof result.fix === 'string' ? result.fix : null,
          restored: typeof result.restored === 'boolean' ? result.restored : null,
          pending: true,
        });
        toast.error('Saved, but nginx did not reload', 'Use Reload nginx once the nginx error is fixed.');
        onRewritten?.();
        resource.reload();
        return;
      }
      const stopped =
        result.pendingApply?.reason === 'nginx_stopped' ||
        (typeof result.message === 'string' && result.message.includes('nginx is not running'));
      if (stopped) {
        setOutcome({
          tone: 'info',
          title: 'Saved; nginx is not running, it will use this when it starts',
          message:
            typeof result.message === 'string' && result.message
              ? result.message
              : 'The rewritten config is saved and will be used when nginx starts.',
          pending: true,
        });
        toast.info('Saved; nginx is not running, it will use this when it starts');
        onRewritten?.();
        resource.reload();
        return;
      }
      if (result.applied === true || result.reloaded === true) {
        setOutcome({
          tone: 'success',
          title: 'Applied',
          message: 'The nginx config was rewritten from the domain settings, tested and reloaded.',
        });
        toast.success('Applied', 'The nginx config now matches the domain settings.');
        onRewritten?.();
        resource.reload();
        return;
      }
      setOutcome({
        tone: result.ok === false ? 'danger' : 'success',
        title: result.ok === false ? 'The rewrite failed' : 'Applied',
        message:
          (typeof result.error === 'string' && result.error) ||
          (typeof result.message === 'string' && result.message) ||
          'The nginx config was rewritten.',
        restored: typeof result.restored === 'boolean' ? result.restored : null,
      });
      onRewritten?.();
      resource.reload();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
        return;
      }
      if (error instanceof ApiError && error.status === 409 && error.code === 'hand_edited') {
        const message =
          typeof error.payload.message === 'string' && error.payload.message
            ? error.payload.message
            : 'This nginx config was edited by hand.';
        const ok = await confirm({
          title: 'Replace the hand-edited nginx config?',
          body: (
            <>
              <p>{message}</p>
              <p className="mt-1.5">
                Your manual version is backed up first, then the config generated from these
                settings is written, tested with nginx -t and reloaded.
              </p>
            </>
          ),
          confirmLabel: 'Overwrite with generated config',
          cancelLabel: 'Keep my file',
          tone: 'danger',
        });
        if (ok) {
          await rewrite(true);
        } else {
          setOutcome({
            tone: 'warning',
            title: 'The hand-edited config was kept',
            message: 'Nothing was changed. The manual nginx file is still in place.',
          });
        }
        return;
      }
      setOutcome(rewriteFailure(error));
      resource.reload();
    } finally {
      setBusy(false);
    }
  };

  const requestRewrite = async () => {
    if (!domain || busy) return;
    const ok = await confirm({
      title: `Rewrite the nginx config for ${domain} from settings?`,
      body: (
        <>
          <p>
            The current file is backed up first, then the config generated from these settings
            is written, tested with nginx -t and nginx is reloaded.
          </p>
          <p className="mt-1.5">
            If nginx -t fails the previous file is restored byte for byte; a failed reload keeps
            the tested file pending until nginx reloads it.
          </p>
        </>
      ),
      confirmLabel: 'Rewrite from settings',
      cancelLabel: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    await rewrite(false);
  };

  const data = resource.data;
  const status = data?.status;

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={domain ? `Nginx config for ${domain}` : 'Nginx config status'}
      description="Compare the nginx file on disk with the config generated from this domain's settings."
      size="lg"
      preventClose={busy}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Close
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!domain || busy || (resource.loading && !data)}
            icon={<FileDiff className="size-3.5" aria-hidden="true" />}
            onClick={() => void requestRewrite()}
          >
            Rewrite from settings
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {elevation && (
          <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
        )}
        {outcome && (
          <InlineAlert tone={outcome.tone} title={outcome.title}>
            <p className="whitespace-pre-wrap break-words">{outcome.message}</p>
            {outcome.fix && (
              <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                <span className="font-medium">Fix:</span> {outcome.fix}
              </p>
            )}
            {outcome.restored === true && (
              <p className="mt-1.5 text-2xs text-muted">previous configuration restored</p>
            )}
            {outcome.pending && (
              <p className="mt-1.5 text-2xs text-faint">
                Saved changes are not applied yet; use Reload nginx once the problem is fixed.
              </p>
            )}
            {outcome.restored === false && (
              <p className="mt-1.5 text-2xs text-warn">
                The previous configuration could not be confirmed restored; check the file.
              </p>
            )}
          </InlineAlert>
        )}

        {!data && (resource.loading || resource.error) ? (
          resource.error && !resource.loading ? (
            <ErrorState
              error={resource.error}
              title="Could not read the config status"
              onRetry={resource.reload}
              className="border-0"
            />
          ) : (
            <div className="space-y-2" aria-busy="true" aria-label="Loading config status">
              <Skeleton className="h-9 rounded-md" />
              <Skeleton className="h-32 rounded-md" />
            </div>
          )
        ) : data ? (
          <>
            <div className="space-y-1 rounded-md border border-line bg-raised/30 px-3 py-2 text-2xs text-muted">
              {data.file && (
                <div className="break-all font-mono text-ink">{data.file}</div>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {data.matches && <span>Status: {data.matches}</span>}
                {typeof data.matchesSettings === 'boolean' && (
                  <span>
                    Matches settings: {data.matchesSettings ? 'yes' : 'no'}
                  </span>
                )}
                {data.reason && <span className="break-words">{data.reason}</span>}
              </div>
            </div>
            {status === 'missing' && (
              <InlineAlert tone="warning" title="The nginx file is missing">
                Saving the domain or Rewrite from settings writes and tests the file again.
              </InlineAlert>
            )}
            {data.matchesSettings === false && (
              <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn">
                <RefreshCw className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <p>{CONFIG_MISMATCH_TEXT}.</p>
              </div>
            )}
            {typeof data.diff === 'string' && data.diff.trim() ? (
              <DiffBlock diff={data.diff} label="Configuration diff" emptyText="No differences." />
            ) : (
              <p className="text-xs text-muted">
                {data.matchesSettings === false
                  ? 'No unified diff was reported by the server.'
                  : 'The nginx file matches the domain settings.'}
              </p>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
