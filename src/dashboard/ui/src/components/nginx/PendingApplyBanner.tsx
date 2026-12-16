import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { PendingApply } from '../../lib/types';
import { Button } from '../ui/Button';
import { CopyButton } from '../ui/CopyButton';
import { ElevationCallout, elevationFrom } from '../ui/ElevationCallout';
import { InlineAlert } from '../ui/States';
import { useToast } from '../ui/Toast';

function firstLine(value: string | null | undefined): string | null {
  if (!value) return null;
  const line = value
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ?? null;
}

function pendingDetail(pending: PendingApply): string {
  const detail = firstLine(pending.detail);
  if (pending.reason === 'nginx_stopped') {
    return 'nginx is not running; it will use the saved configuration when it starts.';
  }
  if (pending.reason === 'reload_failed') {
    return detail ?? 'nginx -t passed but nginx could not be reloaded.';
  }
  if (pending.reason === 'service_unreachable') {
    return detail ?? 'The Easy DevOps service could not be reached to reload nginx.';
  }
  return detail ?? 'The saved configuration has not been applied yet.';
}

function reloadFailure(error: unknown): { message: string; fix: string | null } {
  if (error instanceof ApiError) {
    const payload = error.payload;
    const message =
      typeof payload.error === 'string' && payload.error
        ? payload.error
        : typeof payload.message === 'string' && payload.message
          ? payload.message
          : typeof payload.detail === 'string' && payload.detail
            ? payload.detail
            : error.message;
    const output = typeof payload.output === 'string' && payload.output ? payload.output : null;
    return {
      message: output ? `${message}\n${output}` : message,
      fix: typeof payload.fix === 'string' && payload.fix ? payload.fix : null,
    };
  }
  return {
    message: error instanceof Error ? error.message : 'nginx did not reload the saved configuration.',
    fix: null,
  };
}

/**
 * D.9 (1.4.11): "Saved changes not applied yet" banner. State comes from
 * `pendingApply` (GET /api/nginx/status) or `pendingNginxApply` (GET
 * /api/service); it is never dismissed permanently. Reloading nginx clears the
 * server-side marker, and a failure shows the exact error (including any
 * access-denied cause and fix).
 */
export function PendingApplyBanner({
  pending,
  onReloaded,
  className,
}: {
  pending: PendingApply | null | undefined;
  onReloaded?: () => void;
  className?: string;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; fix: string | null } | null>(null);
  const [elevation, setElevation] = useState<ReturnType<typeof elevationFrom>>(null);
  const [appliedKey, setAppliedKey] = useState<string | null>(null);

  if (!pending || pending.pending !== true) return null;
  const key = `${pending.at ?? ''}|${pending.reason ?? ''}|${pending.files?.join(',') ?? ''}`;
  if (appliedKey === key) return null;

  const reload = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setElevation(null);
    try {
      const result = await api.nginx.reload();
      const failed =
        result.ok === false ||
        result.success === false ||
        result.code === 'reload_failed' ||
        (typeof result.error === 'string' && result.error.length > 0);
      if (failed) {
        setError({
          message:
            (typeof result.error === 'string' && result.error) ||
            (typeof result.output === 'string' && result.output) ||
            'nginx did not reload the saved configuration.',
          fix: typeof result.fix === 'string' ? result.fix : null,
        });
        return;
      }
      setAppliedKey(key);
      toast.success('Applied — nginx reloaded', 'Saved changes are live now.');
      onReloaded?.();
    } catch (caught) {
      const refused = elevationFrom(caught);
      if (refused) setElevation(refused);
      else setError(reloadFailure(caught));
    } finally {
      setBusy(false);
    }
  };

  const detail = pendingDetail(pending);
  const files = Array.isArray(pending.files) ? pending.files : [];

  return (
    <div className={className}>
      <InlineAlert
        tone="warning"
        title="Saved changes not applied yet"
        action={
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
            onClick={() => void reload()}
          >
            Reload nginx
          </Button>
        }
      >
        <p className="break-words">{detail}</p>
        {files.length > 0 && (
          <ul className="mt-1.5 space-y-0.5">
            {files.map((file) => (
              <li key={file} className="break-all font-mono text-2xs text-muted">
                {file}
              </li>
            ))}
          </ul>
        )}
        {error && (
          <div className="mt-2.5 rounded-md border border-bad/30 bg-bad-soft px-3 py-2 text-2xs text-bad">
            <div className="flex items-start justify-between gap-2">
              <p className="whitespace-pre-wrap break-words font-medium">{error.message}</p>
              <CopyButton value={error.message} label="Copy reload error" />
            </div>
            {error.fix && (
              <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-warn">
                <span className="font-medium">Fix:</span> {error.fix}
              </p>
            )}
          </div>
        )}
      </InlineAlert>
      {elevation && (
        <ElevationCallout
          info={elevation}
          onDismiss={() => setElevation(null)}
          className="mt-2"
        />
      )}
    </div>
  );
}
