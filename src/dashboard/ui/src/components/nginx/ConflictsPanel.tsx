import { useState } from 'react';
import { AlertTriangle, FileWarning, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { NginxConflictsResponse, ServerNameConflictDefinition } from '../../lib/types';
import { useConfirm, useResource } from '../../hooks/useResource';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardBody, CardHeader } from '../ui/Card';
import { ErrorState, InlineAlert, Skeleton } from '../ui/States';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { useToast } from '../ui/Toast';

interface ResolveOutcome {
  ok: boolean;
  message: string;
  fix?: string | null;
  restored?: boolean | null;
  movedTo?: string | null;
  reloaded?: boolean | null;
}

function definitionBadges(definition: ServerNameConflictDefinition) {
  const badges: Array<{ label: string; tone: 'ok' | 'warn' | 'info' | 'neutral' }> = [];
  if (definition.used) badges.push({ label: 'Used', tone: 'ok' });
  if (!definition.used && definition.legacy) badges.push({ label: 'Legacy duplicate', tone: 'warn' });
  if (definition.managed) badges.push({ label: 'Managed', tone: 'info' });
  if (!definition.used && !definition.legacy) badges.push({ label: 'Duplicate', tone: 'neutral' });
  return badges;
}

/**
 * D.3 (1.4.11): conflicting server names from GET /api/nginx/conflicts. Every
 * definition file is shown with its classification (used, legacy duplicate,
 * managed). Only a non-winning legacy duplicate can be moved to the backup
 * folder — never deleted — after the confirmation.
 */
export function ConflictsPanel({
  refreshToken = 0,
  onResolved,
}: {
  refreshToken?: number;
  onResolved?: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const resource = useResource<NginxConflictsResponse>(
    (signal) => api.nginx.conflicts(signal),
    [refreshToken]
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ResolveOutcome | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);

  const data = resource.data;
  const conflicts = data?.conflicts ?? [];

  const moveDuplicate = async (
    name: string,
    definition: ServerNameConflictDefinition
  ) => {
    if (busyKey) return;
    const ok = await confirm({
      title: `Move the duplicate definition for ${name}?`,
      body: (
        <>
          <p>The file is moved to the backup folder, never deleted.</p>
          <p className="mt-1.5 break-all font-mono text-2xs text-muted">{definition.file}</p>
        </>
      ),
      confirmLabel: 'Move duplicate to backup',
      cancelLabel: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    setBusyKey(`${name}:${definition.file}`);
    setOutcome(null);
    setElevation(null);
    try {
      const result = await api.nginx.resolveConflict(name, definition.file);
      if (result.ok === true) {
        const restored = result.restored === true;
        const reloaded = result.reloaded !== false;
        setOutcome({
          ok: true,
          movedTo: typeof result.movedTo === 'string' ? result.movedTo : null,
          reloaded,
          message: restored
            ? 'The previous state was restored.'
            : reloaded
              ? 'Moved to the backup folder and nginx reloaded.'
              : 'Moved to the backup folder; nginx was not reloaded.',
        });
        toast.success(
          'Duplicate moved to backup',
          result.movedTo ? `${result.movedTo}${reloaded ? ' · nginx reloaded' : ''}` : undefined
        );
        resource.reload();
        onResolved?.();
        return;
      }
      setOutcome({
        ok: false,
        message:
          (typeof result.error === 'string' && result.error) ||
          (typeof result.message === 'string' && result.message) ||
          'Could not resolve the server-name conflict.',
        fix: typeof result.fix === 'string' ? result.fix : null,
        restored: typeof result.restored === 'boolean' ? result.restored : null,
      });
      resource.reload();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else if (error instanceof ApiError) {
        const payload = error.payload;
        setOutcome({
          ok: false,
          message:
            typeof payload.error === 'string' && payload.error
              ? payload.error
              : typeof payload.message === 'string' && payload.message
                ? payload.message
                : error.message,
          fix: typeof payload.fix === 'string' ? payload.fix : null,
          restored: typeof payload.restored === 'boolean' ? payload.restored : null,
        });
      } else {
        setOutcome({
          ok: false,
          message: error instanceof Error ? error.message : 'Could not resolve the conflict.',
          restored: null,
        });
      }
      resource.reload();
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={<FileWarning className="size-4" aria-hidden="true" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            Server name conflicts
            {data && (
              <Badge tone={conflicts.length > 0 ? 'warn' : 'ok'}>{conflicts.length}</Badge>
            )}
          </span>
        }
        description="Files that define the same server name on the same port. nginx uses the first one it loads."
        actions={
          <Button
            variant="secondary"
            size="sm"
            loading={resource.loading}
            icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
            onClick={resource.reload}
          >
            Refresh
          </Button>
        }
      />
      <CardBody className="space-y-3">
        {elevation && (
          <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
        )}
        {outcome && (
          <InlineAlert
            tone={outcome.ok ? 'success' : 'danger'}
            title={outcome.ok ? 'Duplicate moved' : 'Could not move the duplicate'}
          >
            {outcome.ok ? (
              <>
                <p className="break-words">
                  {outcome.movedTo ? `Moved to ${outcome.movedTo}. ` : ''}
                  {outcome.message}
                </p>
              </>
            ) : (
              <>
                <p className="whitespace-pre-wrap break-words">{outcome.message}</p>
                {outcome.fix && (
                  <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                    <span className="font-medium">Fix:</span> {outcome.fix}
                  </p>
                )}
                {outcome.restored === true && (
                  <p className="mt-1.5 flex items-center gap-1.5 text-2xs text-muted">
                    <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                    The file was put back where it was.
                  </p>
                )}
                {outcome.restored === false && (
                  <p className="mt-1.5 flex items-center gap-1.5 text-2xs text-warn">
                    <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                    The previous state could not be confirmed; check nginx and the file before
                    trying again.
                  </p>
                )}
              </>
            )}
          </InlineAlert>
        )}

        {!data && resource.loading ? (
          <div className="space-y-2" aria-busy="true" aria-label="Loading server name conflicts">
            <Skeleton className="h-14 rounded-md" />
            <Skeleton className="h-14 rounded-md" />
          </div>
        ) : !data && resource.error ? (
          <ErrorState
            error={resource.error}
            title="Could not read the server name conflicts"
            onRetry={resource.reload}
            className="border-0"
          />
        ) : conflicts.length === 0 ? (
          <p className="text-xs text-muted">
            No conflicting server names were reported by nginx -t.
          </p>
        ) : (
          <ul className="space-y-2.5">
            {conflicts.map((conflict) => (
              <li
                key={`${conflict.name}:${conflict.port}`}
                className="rounded-md border border-line bg-raised/30 p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-xs font-semibold text-ink">
                    {conflict.name}
                  </span>
                  <Badge tone="neutral">port {conflict.port}</Badge>
                  {conflict.definitions.length > 1 && (
                    <span className="text-2xs text-muted">
                      {conflict.definitions.length} definitions
                    </span>
                  )}
                </div>
                <ul className="mt-2 space-y-1.5">
                  {conflict.definitions.map((definition) => {
                    const canMove = !definition.used && definition.legacy;
                    const key = `${conflict.name}:${definition.file}:${definition.line}`;
                    return (
                      <li
                        key={key}
                        className="flex flex-col gap-2 rounded border border-line/70 bg-surface px-2.5 py-2 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0">
                          <div className="break-all font-mono text-2xs text-ink">
                            {definition.file}
                            <span className="text-faint">:{definition.line}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            {definitionBadges(definition).map((badge) => (
                              <Badge key={badge.label} tone={badge.tone}>
                                {badge.label}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        {canMove && (
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busyKey === `${conflict.name}:${definition.file}`}
                            disabled={busyKey !== null}
                            onClick={() => void moveDuplicate(conflict.name, definition)}
                          >
                            Move duplicate to backup
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}
