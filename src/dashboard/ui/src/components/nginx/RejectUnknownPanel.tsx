import { useState } from 'react';
import { Ban, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { RejectUnknownStatus } from '../../lib/types';
import { formatDateTime, pluralize } from '../../lib/format';
import { useConfirm, useResource } from '../../hooks/useResource';
import { useToast } from '../ui/Toast';
import { Badge, StatusDot } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardBody, CardHeader } from '../ui/Card';
import { ContentTransition } from '../ui/ContentTransition';
import { Switch } from '../ui/Field';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { ErrorState, InlineAlert, PageSkeleton, Skeleton } from '../ui/States';

function actionMessage(error: unknown): { code: string | null; message: string; fix: string | null } {
  if (error instanceof ApiError) {
    const payload = error.payload;
    return {
      code: error.code ?? (typeof payload.code === 'string' ? payload.code : null),
      message:
        typeof payload.message === 'string' && payload.message
          ? payload.message
          : typeof payload.error === 'string' && payload.error
            ? payload.error
            : error.message,
      fix: typeof payload.fix === 'string' && payload.fix ? payload.fix : null,
    };
  }
  return {
    code: null,
    message: error instanceof Error ? error.message : 'The setting could not be changed.',
    fix: null,
  };
}

function modeLabel(mode: RejectUnknownStatus['mode']): string {
  if (mode === 'reject_handshake') return 'TLS handshake rejected (ssl_reject_handshake on)';
  if (mode === 'self_signed') return 'Self-signed certificate, then connection dropped';
  return 'Not active';
}

/**
 * Nginx → Reject unknown domains (1.4.10, Part B). Reads GET
 * /api/nginx/reject-unknown and toggles it with POST. A distribution default
 * site is only disabled after the operator confirms "Back up and disable it";
 * other conflicts and permission refusals show the server's fix.
 */
export function RejectUnknownPanel({ refreshToken = 0 }: { refreshToken?: number }) {
  const toast = useToast();
  const confirm = useConfirm();
  const resource = useResource<RejectUnknownStatus>(
    (signal) => api.nginx.rejectUnknown(signal),
    [refreshToken]
  );
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);

  const data = resource.data;

  const toggle = async (enabled: boolean) => {
    if (!data || busy) return;
    setBusy(true);
    setActionError(null);
    setElevation(null);
    try {
      await api.nginx.setRejectUnknown({ enabled });
      toast.success(
        enabled ? 'Unknown domains will be rejected' : 'Reject unknown domains is off',
        enabled ? 'The catch-all default server is written, tested and nginx reloaded.' : undefined
      );
      resource.reload();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'needs_confirmation'
      ) {
        const file =
          typeof error.payload.file === 'string' && error.payload.file
            ? error.payload.file
            : data.conflicts.find((entry) => entry.distroDefault)?.file ??
              'the distribution default site';
        const fix = typeof error.payload.fix === 'string' ? error.payload.fix : null;
        const ok = await confirm({
          title: 'Disable the distribution default site?',
          body: (
            <>
              <p>
                <span className="break-all font-mono text-ink">{file}</span> is the distribution
                default site and also claims <span className="font-mono">default_server</span>.
                It is backed up and disabled first (the original is never deleted), then the
                catch-all default server is enabled.
              </p>
              {fix && <p className="mt-1.5 text-2xs">{fix}</p>}
            </>
          ),
          confirmLabel: 'Back up and disable it',
          cancelLabel: 'Cancel',
          tone: 'danger',
        });
        if (ok) {
          try {
            await api.nginx.setRejectUnknown({
              enabled,
              confirmDisableDistroDefault: true,
            });
            toast.success(
              'Unknown domains will be rejected',
              'The distribution default site was backed up and disabled.'
            );
            resource.reload();
          } catch (retryError) {
            const retryElevation = elevationFrom(retryError);
            if (retryElevation) setElevation(retryElevation);
            else setActionError(retryError);
          }
        }
      } else {
        setActionError(error);
      }
    } finally {
      setBusy(false);
    }
  };

  const fetchElevation = elevationFrom(resource.error);
  const failure = actionError ? actionMessage(actionError) : null;
  const severity =
    failure?.code === 'needs_root' || failure?.code === 'needs_permission'
      ? 'warning'
      : 'danger';
  const failureTitle =
    failure?.code === 'default_server_conflict'
      ? 'Another default server is configured'
      : failure?.code === 'needs_root' || failure?.code === 'needs_permission'
        ? 'The nginx files cannot be changed from this dashboard'
        : 'Reject unknown domains could not be changed';

  const seen = data
    ? data.unknownHostsSeen ?? {
        hosts: data.hosts ?? [],
        source: data.source ?? '',
        note: data.note ?? '',
      }
    : null;
  const hosts = seen?.hosts ?? [];
  const note = seen?.note ?? '';

  const hostList = (
    <ul className="mt-1.5 space-y-1">
      {hosts.map((entry) => (
        <li
          key={entry.host}
          className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded border border-line/70 bg-raised/40 px-2.5 py-1.5"
        >
          <span className="break-all font-mono text-xs text-ink">{entry.host}</span>
          <span className="text-2xs tabular-nums text-muted">
            {pluralize(entry.count, 'request')}
            {entry.lastSeen ? ` · last seen ${formatDateTime(entry.lastSeen)}` : ''}
          </span>
        </li>
      ))}
    </ul>
  );

  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={<Ban className="size-4" aria-hidden="true" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            Reject unknown domains
            {data && (
              <Badge tone={data.enabled ? 'ok' : 'neutral'} dot>
                {data.enabled ? 'Enabled' : 'Off'}
              </Badge>
            )}
          </span>
        }
        description="Answer host names that match no configured domain with a default server that drops the connection."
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
      <CardBody>
        <ContentTransition
          transitionKey="reject-unknown"
          ready={data != null || resource.error != null}
          skeleton={
            <PageSkeleton>
              <Skeleton className="h-10 w-full rounded-md" />
              <Skeleton className="h-20 w-full rounded-md" />
            </PageSkeleton>
          }
        >
          {data == null ? (
            fetchElevation ? (
              <ElevationCallout info={fetchElevation} />
            ) : (
              <ErrorState
                error={resource.error}
                title="Could not read the reject-unknown state"
                onRetry={resource.reload}
                className="border-0"
              />
            )
          ) : (
            <div className="space-y-4">
              <Switch
                checked={data.enabled}
                onChange={(checked) => void toggle(checked)}
                disabled={busy}
                label="Reject unknown domains"
                description="Writes 00-easy-devops-catchall.conf, tests it with nginx -t and reloads nginx. Unknown host names are dropped on ports 80 and 443."
              />

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-muted">
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone={data.enabled ? 'ok' : 'neutral'} />
                  Mode:{' '}
                  <span className="font-medium text-ink">{modeLabel(data.mode)}</span>
                </span>
                {data.nginxVersion && (
                  <span>
                    nginx <span className="font-mono text-ink">{data.nginxVersion}</span>
                  </span>
                )}
              </div>

              {elevation && (
                <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
              )}

              {failure && (
                <InlineAlert tone={severity} title={failureTitle}>
                  <p className="break-words">{failure.message}</p>
                  {failure.fix && (
                    <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                      <span className="font-medium">Fix:</span> {failure.fix}
                    </p>
                  )}
                </InlineAlert>
              )}

              {data.conflicts.length > 0 && (
                <div className="rounded-md border border-warn/25 bg-warn-soft px-3 py-2 text-2xs text-warn">
                  <div className="font-medium">Other default_server blocks</div>
                  <ul className="mt-1 space-y-0.5">
                    {data.conflicts.map((entry, index) => (
                      <li key={`${entry.file}:${entry.line}:${index}`} className="break-all">
                        <span className="font-mono text-ink">{entry.file}</span> — port {entry.port},
                        line {entry.line}
                        {entry.distroDefault ? ' (distribution default site)' : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {!data.enabled && data.notice ? (
                <InlineAlert tone="warning" title="Reject unknown domains is off">
                  {hosts.length > 0 ? (
                    <>
                      <p>
                        Unknown host names were seen in the last 7 days. Turning this on answers
                        them with the catch-all default server.
                      </p>
                      {hostList}
                      {note && <p className="mt-1.5 text-2xs text-faint">{note}</p>}
                    </>
                  ) : (
                    <p>{note || 'No unknown hosts could be read from the logs in the last 7 days.'}</p>
                  )}
                </InlineAlert>
              ) : hosts.length > 0 ? (
                <div className="rounded-md border border-line bg-raised/30 px-3 py-2 text-2xs text-muted">
                  <div className="font-medium text-ink">
                    Unknown hosts seen in the last 7 days
                    {seen?.source ? (
                      <span className="ml-1 font-normal text-faint">({seen.source})</span>
                    ) : null}
                  </div>
                  {hostList}
                </div>
              ) : note ? (
                <p className="text-2xs text-faint">{note}</p>
              ) : null}
            </div>
          )}
        </ContentTransition>
      </CardBody>
    </Card>
  );
}
