import { useState } from 'react';
import { RefreshCw, ShieldAlert, Wrench } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { NginxOwner, NginxStartupEntry } from '../../lib/types';
import { cn } from '../../lib/cn';
import { useResource } from '../../hooks/useResource';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { CopyButton } from '../ui/CopyButton';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { ErrorState, InlineAlert, Skeleton } from '../ui/States';
import { useToast } from '../ui/Toast';
import { OwnerFixDialog, type OwnerFixDialogError, type OwnerFixKind } from './OwnerFixDialog';

function entryLabel(entry: NginxStartupEntry): string {
  return (
    entry.file ??
    entry.name ??
    entry.path ??
    (typeof entry.detail === 'string' ? entry.detail : null) ??
    'startup entry'
  );
}

function entryKind(entry: NginxStartupEntry): string {
  const kind = typeof entry.kind === 'string' && entry.kind ? entry.kind : 'entry';
  if (kind === 'shortcut') return 'shortcut';
  if (kind === 'script') return 'script';
  if (kind === 'task') return 'scheduled task';
  if (kind === 'service') return 'service';
  return kind;
}

function movedLabel(item: unknown): string {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    const record = item as Record<string, unknown>;
    for (const key of ['movedTo', 'target', 'backupPath', 'file', 'name']) {
      if (typeof record[key] === 'string' && record[key]) return record[key] as string;
    }
  }
  return JSON.stringify(item);
}

function failureFrom(error: unknown, fallback: string): OwnerFixDialogError {
  if (error instanceof ApiError) {
    const payload = error.payload;
    const message =
      typeof payload.error === 'string' && payload.error
        ? payload.error
        : typeof payload.message === 'string' && payload.message
          ? payload.message
          : typeof payload.detail === 'string' && payload.detail
            ? payload.detail
            : error.message || fallback;
    return {
      message,
      fix: typeof payload.fix === 'string' && payload.fix ? payload.fix : null,
      restored:
        typeof payload.restored === 'boolean' ? payload.restored : null,
    };
  }
  return {
    message: error instanceof Error ? error.message : fallback,
    fix: null,
    restored: null,
  };
}

/**
 * 1.4.11 Part B: who owns the running nginx master, the fix sentence when it is
 * not the Easy DevOps service, the startup entries that start nginx, and the
 * two confirmed actions (owner fix and startup cleanup). Used on the Nginx
 * page and in Settings → Service. Every failure leaves the server's restored
 * flag visible; an elevation refusal shows the exact command instead of
 * pretending anything ran.
 */
export function NginxOwnerPanel({
  initial = null,
  onChanged,
  refreshToken = 0,
  className,
}: {
  initial?: NginxOwner | null;
  onChanged?: () => void;
  refreshToken?: number;
  className?: string;
}) {
  const toast = useToast();
  const resource = useResource<NginxOwner>((signal) => api.nginx.owner(signal), [refreshToken]);
  const owner = resource.data ?? initial;
  const [dialog, setDialog] = useState<OwnerFixKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<OwnerFixDialogError | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [result, setResult] = useState<{
    kind: OwnerFixKind;
    message: string;
    moved?: string[];
  } | null>(null);

  const fetchElevation = elevationFrom(resource.error);
  const service = owner?.isService === true;
  const running = owner?.running === true;
  const notService = Boolean(owner) && running && !service;

  const reload = () => {
    resource.reload();
    onChanged?.();
  };

  const openDialog = (kind: OwnerFixKind) => {
    setDialogError(null);
    setElevation(null);
    setDialog(kind);
  };

  const confirmFixOwner = async () => {
    if (busy) return;
    setBusy(true);
    setDialogError(null);
    setElevation(null);
    try {
      const outcome = await api.nginx.ownerFix();
      if (outcome.ok === true) {
        setDialog(null);
        setResult({
          kind: 'owner-fix',
          message:
            typeof outcome.message === 'string' && outcome.message
              ? outcome.message
              : 'nginx is now owned by the Easy DevOps service.',
        });
        toast.success('Nginx owner fixed', 'nginx is now owned by the Easy DevOps service.');
        reload();
        return;
      }
      if (outcome.code === 'needs_confirmation') {
        setDialog('owner-fix');
        return;
      }
      setDialogError({
        message:
          (typeof outcome.error === 'string' && outcome.error) ||
          (typeof outcome.message === 'string' && outcome.message) ||
          'The nginx owner fix failed.',
        fix: typeof outcome.fix === 'string' ? outcome.fix : null,
        restored: typeof outcome.restored === 'boolean' ? outcome.restored : null,
      });
      resource.reload();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setDialog(null);
        setElevation(refused);
      } else if (error instanceof ApiError && error.code === 'needs_confirmation') {
        setDialog('owner-fix');
      } else {
        setDialogError(failureFrom(error, 'The nginx owner fix failed.'));
        resource.reload();
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmCleanup = async () => {
    if (busy) return;
    setBusy(true);
    setDialogError(null);
    setElevation(null);
    try {
      const outcome = await api.nginx.startupCleanup(owner?.startupEntries ?? []);
      if (outcome.ok === true) {
        const moved = (Array.isArray(outcome.moved) ? outcome.moved : []).map(movedLabel);
        setDialog(null);
        setResult({
          kind: 'startup-cleanup',
          message:
            moved.length > 0
              ? `${moved.length} startup ${moved.length === 1 ? 'entry was' : 'entries were'} moved to the backup folder (never deleted).`
              : 'No startup entries needed to be moved. Nothing was deleted.',
          moved,
        });
        toast.success('Startup entries cleaned up', moved.length > 0 ? 'Moved to the backup folder, never deleted.' : undefined);
        reload();
        return;
      }
      if (outcome.code === 'needs_confirmation') {
        setDialog('startup-cleanup');
        return;
      }
      setDialogError({
        message:
          (typeof outcome.error === 'string' && outcome.error) ||
          (typeof outcome.message === 'string' && outcome.message) ||
          'Could not clean up the nginx startup entries.',
        fix: typeof outcome.fix === 'string' ? outcome.fix : null,
        restored: typeof outcome.restored === 'boolean' ? outcome.restored : null,
      });
      resource.reload();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setDialog(null);
        setElevation(refused);
      } else if (error instanceof ApiError && error.code === 'needs_confirmation') {
        setDialog('startup-cleanup');
      } else {
        setDialogError(failureFrom(error, 'Could not clean up the nginx startup entries.'));
        resource.reload();
      }
    } finally {
      setBusy(false);
    }
  };

  if (owner && owner.supported !== true) return null;

  if (!owner && resource.loading) {
    return (
      <div className={cn('space-y-2', className)}>
        <Skeleton className="h-10 rounded-md" />
        <Skeleton className="h-8 w-2/3 rounded-md" />
      </div>
    );
  }

  if (!owner && resource.error) {
    return (
      <div className={className}>
        {fetchElevation ? (
          <ElevationCallout info={fetchElevation} />
        ) : (
          <ErrorState
            error={resource.error}
            title="Could not read the nginx owner"
            onRetry={resource.reload}
            className="border-0"
          />
        )}
      </div>
    );
  }

  if (!owner) return null;

  const ownerSummary = !running
    ? 'nginx is not running'
    : service
      ? `${owner.ownerName ?? 'the Easy DevOps service'} (the Easy DevOps service)`
      : `${owner.ownerName ?? owner.owner ?? 'another account'} — not the Easy DevOps service`;
  const entries = Array.isArray(owner.startupEntries) ? owner.startupEntries : [];

  return (
    <div className={cn('space-y-3', className)}>
      {notService ? (
        <InlineAlert
          tone="warning"
          title="Nginx owner"
          action={
            <Button
              variant="secondary"
              size="sm"
              icon={<Wrench className="size-3.5" aria-hidden="true" />}
              onClick={() => openDialog('owner-fix')}
            >
              Fix owner
            </Button>
          }
        >
          <p className="break-words">
            <span className="font-medium text-ink">Nginx owner:</span> {ownerSummary}.
          </p>
          {typeof owner.text === 'string' && owner.text && (
            <p className="mt-1 break-words">{owner.text}</p>
          )}
          {owner.fix && (
            <p className="mt-1.5 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
              <span className="font-medium">Fix:</span> {owner.fix}
            </p>
          )}
        </InlineAlert>
      ) : (
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs',
            service
              ? 'border-ok/25 bg-ok-soft/40 text-muted'
              : 'border-line bg-raised/30 text-muted'
          )}
        >
          <p className="min-w-0 break-words">
            <span className="font-medium text-ink">Nginx owner:</span> {ownerSummary}
            {typeof owner.text === 'string' && owner.text ? `. ${owner.text}` : ''}
          </p>
          {service && (
            <Badge tone="ok" dot>
              Easy DevOps service
            </Badge>
          )}
        </div>
      )}

      {elevation && (
        <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
      )}

      {result && (
        <InlineAlert
          tone={result.kind === 'owner-fix' ? 'success' : 'info'}
          title={result.kind === 'owner-fix' ? 'Nginx owner fixed' : 'Startup entries moved'}
        >
          <p className="break-words">{result.message}</p>
          {result.moved && result.moved.length > 0 && (
            <ul className="mt-1.5 space-y-0.5">
              {result.moved.map((item, index) => (
                <li key={`${item}:${index}`} className="break-all font-mono text-2xs text-muted">
                  Moved to backup: {item}
                </li>
              ))}
            </ul>
          )}
        </InlineAlert>
      )}

      <div className="rounded-md border border-line bg-raised/30 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-ink">Nginx startup entries</h3>
            <Badge tone={entries.length > 0 ? 'warn' : 'neutral'}>{entries.length}</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              loading={resource.loading}
              icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
              onClick={resource.reload}
            >
              Refresh
            </Button>
            {entries.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon={<ShieldAlert className="size-3.5" aria-hidden="true" />}
                onClick={() => openDialog('startup-cleanup')}
              >
                Clean up startup entries
              </Button>
            )}
          </div>
        </div>
        {entries.length === 0 ? (
          <p className="mt-2 text-2xs text-muted">No nginx startup entries were found.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {entries.map((entry, index) => (
              <li
                key={`${entryLabel(entry)}:${index}`}
                className="flex flex-wrap items-center gap-2 rounded border border-line/70 bg-surface px-2.5 py-1.5 text-2xs"
              >
                <Badge tone="neutral">{entryKind(entry)}</Badge>
                <span className="min-w-0 flex-1 break-all font-mono text-muted">
                  {entryLabel(entry)}
                </span>
                {entry.user && <span className="text-faint">{entry.user}</span>}
                {entry.path && entry.path !== entryLabel(entry) && (
                  <span className="break-all font-mono text-faint">{entry.path}</span>
                )}
                <CopyButton value={entryLabel(entry)} label="Copy startup entry path" />
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-2xs text-faint">
          Cleanup moves shortcuts and scripts to the backup folder and exports tasks or services
          before disabling them; nothing is ever deleted.
        </p>
      </div>

      <OwnerFixDialog
        open={dialog !== null}
        kind={dialog ?? 'owner-fix'}
        busy={busy}
        error={dialogError}
        elevation={elevation}
        onCancel={() => {
          if (!busy) {
            setDialog(null);
            setDialogError(null);
          }
        }}
        onConfirm={() => {
          if (dialog === 'owner-fix') void confirmFixOwner();
          else if (dialog === 'startup-cleanup') void confirmCleanup();
        }}
      />
    </div>
  );
}
