import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { ChallengeFixPreview, ChallengeFixResult } from '../../lib/types';
import { useResource } from '../../hooks/useResource';
import { Button } from '../ui/Button';
import { DiffBlock } from '../ui/DiffBlock';
import { ElevationCallout, elevationFrom } from '../ui/ElevationCallout';
import { Modal } from '../ui/Modal';
import { ContentTransition } from '../ui/ContentTransition';
import { InlineAlert, Skeleton } from '../ui/States';

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const payload = error.payload;
    if (typeof payload.error === 'string' && payload.error) return payload.error;
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    if (typeof payload.detail === 'string' && payload.detail) return payload.detail;
    if (typeof payload.output === 'string' && payload.output) return payload.output;
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

/**
 * Preview then apply the one-click ACME challenge-location fix
 * (`POST /api/ssl/fix-challenge/:domain`). Preview writes nothing; Apply sends
 * `confirm: true`; the result shows the backup id and any error text.
 */
export function ChallengeFixDialog({
  domain,
  onClose,
  onApplied,
}: {
  domain: string | null;
  onClose: () => void;
  onApplied?: () => void;
}) {
  const open = domain !== null;
  const preview = useResource<{
    domain: string;
    preview: ChallengeFixPreview | null;
    error: unknown;
  }>(
    async () => {
      const target = domain ?? '';
      try {
        const data = (await api.ssl.fixChallenge(target, false)) as ChallengeFixPreview;
        return { domain: target, preview: data, error: null };
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        return { domain: target, preview: null, error };
      }
    },
    [domain],
    { enabled: open }
  );

  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<ChallengeFixResult | null>(null);
  const [applyError, setApplyError] = useState<unknown>(null);

  useEffect(() => {
    setApplying(false);
    setApplyResult(null);
    setApplyError(null);
  }, [domain]);

  // Preview state belongs to the current domain only: a previous domain's
  // diff/error can never be shown or approved for a new one.
  const currentPreview = domain && preview.data?.domain === domain ? preview.data : null;
  const previewData = currentPreview?.preview ?? null;
  const previewError = currentPreview?.error ?? null;

  const apply = async () => {
    if (!domain || !previewData || applying || applyResult) return;
    setApplying(true);
    setApplyError(null);
    try {
      const result = (await api.ssl.fixChallenge(domain, true)) as ChallengeFixResult;
      setApplyResult(result);
      if (result.ok) onApplied?.();
      else setApplyError(new Error(result.error || 'The fix could not be applied.'));
    } catch (error) {
      setApplyError(error);
    } finally {
      setApplying(false);
    }
  };

  const previewElevation = elevationFrom(previewError);
  const applyElevation = elevationFrom(applyError);
  const canApply = Boolean(
    previewData && previewData.changed !== false && previewError == null && !applying
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!applying) onClose();
      }}
      title={domain ? `Fix the challenge location for ${domain}?` : 'Fix the challenge location'}
      description="Adds the ACME challenge location to the nginx config. Nothing is written until you choose Apply; applying backs up the file, tests it with nginx -t and reloads nginx."
      size="lg"
      preventClose={applying}
      footer={
        applyResult ? (
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={applying} data-autofocus>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={applying}
              disabled={!canApply}
              onClick={() => void apply()}
            >
              Apply
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3">
        {applyResult ? (
          <>
            <InlineAlert
              tone={applyResult.ok && !applyResult.error ? 'success' : 'danger'}
              title={
                applyResult.ok && !applyResult.error
                  ? 'The challenge location was added'
                  : 'The fix reported a problem'
              }
            >
              {applyResult.error && (
                <p className="break-words">{applyResult.error}</p>
              )}
              <div className="mt-2 space-y-1 text-2xs">
                <p className="break-all font-mono text-muted">{applyResult.file}</p>
                <p>
                  Backup ID:{' '}
                  <span className="font-mono text-ink">
                    {applyResult.backupId ?? 'none (no backup was needed)'}
                  </span>
                </p>
              </div>
            </InlineAlert>
            {applyResult.diff && (
              <DiffBlock diff={applyResult.diff} label="Applied diff" />
            )}
          </>
        ) : (
          <>
            <ContentTransition
              transitionKey={`fix:${domain ?? 'none'}`}
              ready={!open || currentPreview != null}
              skeleton={
                <div className="space-y-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-40 w-full rounded-md" />
                </div>
              }
            >
              {previewElevation ? (
                <ElevationCallout info={previewElevation} />
              ) : previewError ? (
                <InlineAlert tone="danger" title="Could not preview the fix">
                  <p className="break-words">{errorText(previewError, 'The preview failed.')}</p>
                  <div className="mt-2">
                    <Button variant="secondary" size="sm" onClick={preview.reload}>
                      Try again
                    </Button>
                  </div>
                </InlineAlert>
              ) : previewData ? (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted">
                    <span className="font-mono break-all text-ink">{previewData.file}</span>
                    <span className="text-faint" aria-hidden="true">
                      ·
                    </span>
                    <span>{previewData.mode === 'regenerate' ? 'Regenerate managed config' : 'Insert location'}</span>
                  </div>
                  {previewData.changed === false ? (
                    <InlineAlert tone="info" title="No change is needed">
                      This configuration already serves the ACME challenge location.
                    </InlineAlert>
                  ) : (
                    <>
                      <div className="text-2xs font-medium text-muted">Preview diff — nothing written yet</div>
                      <DiffBlock diff={previewData.diff} label="Preview diff" />
                    </>
                  )}
                </div>
              ) : (
                <p className="flex items-center gap-2 text-xs text-muted">
                  <Loader2 className="spin size-3.5" aria-hidden="true" />
                  Preparing the preview…
                </p>
              )}
            </ContentTransition>

            {applyError != null &&
              (applyElevation ? (
                <ElevationCallout info={applyElevation} />
              ) : (
                <InlineAlert tone="danger" title="The fix could not be applied">
                  <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-2xs">
                    {errorText(applyError, 'The fix failed.')}
                  </pre>
                </InlineAlert>
              ))}
          </>
        )}
      </div>
    </Modal>
  );
}
