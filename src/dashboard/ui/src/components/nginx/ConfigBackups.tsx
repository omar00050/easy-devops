import { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { NginxBackup } from '../../lib/types';
import { formatBytes, formatDateTime } from '../../lib/format';
import { useConfirm, useResource } from '../../hooks/useResource';
import { useToast } from '../ui/Toast';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardBody, CardHeader } from '../ui/Card';
import { ContentTransition } from '../ui/ContentTransition';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { ErrorState, InlineAlert, Skeleton } from '../ui/States';

function backupError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const payload = error.payload;
    if (typeof payload.output === 'string' && payload.output) return payload.output;
    if (typeof payload.error === 'string' && payload.error) return payload.error;
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    if (typeof payload.detail === 'string' && payload.detail) return payload.detail;
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

/**
 * The stored backups for the selected nginx config: newest first, with the
 * time, reason and size, and a confirmed Restore (POST restore).
 */
interface BackupsLoad {
  filename: string;
  backups: NginxBackup[];
  error: unknown;
}

export function ConfigBackups({
  filename,
  reloadToken = 0,
  draftDirty = false,
  onRestored,
}: {
  filename: string | null;
  reloadToken?: number;
  /** True when the editor has unsaved draft text that a restore would discard. */
  draftDirty?: boolean;
  onRestored?: (filename: string) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const resource = useResource<BackupsLoad>(
    async (signal) => {
      const target = filename ?? '';
      try {
        const backups = await api.nginx.backups(target, signal);
        return { filename: target, backups, error: null };
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        return { filename: target, backups: [], error };
      }
    },
    [filename, reloadToken],
    { enabled: Boolean(filename) }
  );
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<unknown>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [restoreNote, setRestoreNote] = useState<string | null>(null);
  const filenameRef = useRef(filename);
  filenameRef.current = filename;

  useEffect(() => {
    setRestoring(null);
    setRestoreError(null);
    setElevation(null);
    setRestoreNote(null);
  }, [filename]);

  if (!filename) return null;

  // The result must belong to this filename; another file's backups are never
  // shown or restorable while its own list is still loading.
  const current = resource.data?.filename === filename ? resource.data : null;
  const fetchError = current?.error ?? null;

  const restore = async (backup: NginxBackup) => {
    if (restoring || !current) return;
    const ok = await confirm({
      title: `Restore this backup of ${filename}?`,
      body: `This backs up the current file first, writes the copy from ${formatDateTime(
        backup.at
      )}, tests it with nginx -t and reloads nginx. If nginx rejects it, the previous version is put back.${
        draftDirty
          ? ' Your unsaved edits in the editor will be discarded when the restored file is loaded.'
          : ''
      }`,
      confirmLabel: 'Restore',
      tone: 'danger',
    });
    if (!ok) return;
    // The selection could have moved while the confirmation was open.
    if (filenameRef.current !== filename) return;

    setRestoring(backup.id);
    setRestoreError(null);
    setElevation(null);
    setRestoreNote(null);
    // A result that arrives after the selection moved belongs to the old
    // file: it is announced by name in a toast and never written into the
    // state the new file shows.
    const stillCurrent = () => filenameRef.current === filename;
    try {
      const result = await api.nginx.restoreConfig(filename, backup.id);
      const note = `Restored — nginx test passed${
        result.reloaded === true ? ' and nginx reloaded' : ''
      }. Backup ID: ${result.backupId ?? 'none'}.`;
      toast.success(`Backup of ${filename} restored`, note);
      if (!stillCurrent()) return;
      setRestoreNote(note);
      resource.reload();
      onRestored?.(filename);
    } catch (error) {
      if (!stillCurrent()) {
        toast.error(`Restoring ${filename} failed`, error instanceof Error ? error.message : String(error));
        return;
      }
      const refused = elevationFrom(error);
      if (refused) setElevation(refused);
      else setRestoreError(error);
    } finally {
      if (stillCurrent()) setRestoring(null);
    }
  };

  const fetchElevation = elevationFrom(fetchError);

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="Backups"
        description="Written before every save. The last 20 backups are kept for each file."
        actions={
          <Button
            variant="secondary"
            size="sm"
            loading={resource.loading}
            icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
            onClick={resource.reload}
          >
            Reload list
          </Button>
        }
      />
      <CardBody className="space-y-3">
        <ContentTransition
          transitionKey={`backups:${filename}`}
          ready={current != null}
          skeleton={
            <div className="space-y-2">
              <Skeleton className="h-9 w-full rounded-md" />
              <Skeleton className="h-9 w-full rounded-md" />
            </div>
          }
        >
          {current == null || current.error != null ? (
            fetchElevation ? (
              <ElevationCallout info={fetchElevation} />
            ) : (
              <ErrorState
                error={fetchError ?? resource.error}
                title="Could not read the backups"
                onRetry={resource.reload}
                className="border-0"
              />
            )
          ) : current.backups.length === 0 ? (
            <p className="text-xs text-muted">
              No backups exist for this file yet. One is written before each save.
            </p>
          ) : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {current.backups.map((backup) => (
                <li
                  key={backup.id}
                  className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-ink">
                      <span>{formatDateTime(backup.at)}</span>
                      <Badge tone="neutral">{backup.reason ?? 'save'}</Badge>
                      <span className="text-2xs tabular-nums text-faint">
                        {formatBytes(backup.size)}
                      </span>
                    </div>
                    <div className="mt-0.5 break-all font-mono text-2xs text-faint">
                      {backup.id}
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={restoring === backup.id}
                    disabled={restoring !== null}
                    onClick={() => void restore(backup)}
                  >
                    Restore
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </ContentTransition>

        {elevation && (
          <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
        )}
        {restoreError != null && (
          <InlineAlert tone="danger" title="Could not restore the backup">
            <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-2xs">
              {backupError(restoreError, 'The restore failed.')}
            </pre>
          </InlineAlert>
        )}
        {restoreNote && <InlineAlert tone="success">{restoreNote}</InlineAlert>}
      </CardBody>
    </Card>
  );
}
