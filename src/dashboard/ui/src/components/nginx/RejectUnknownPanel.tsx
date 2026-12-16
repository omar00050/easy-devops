import { useState } from 'react';
import { Ban, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { ApiErrorPayload, RejectUnknownResult, RejectUnknownStatus } from '../../lib/types';
import { normalizeWarnings, type NormalizedWarning } from '../../lib/warnings';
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

const FAILURE_CODE_VALUES = new Set([
  'elevation_required',
  'nginx_reload_failed',
  'reload_failed',
  'needs_root',
  'needs_permission',
  'config_incomplete',
  'default_server_conflict',
  'needs_confirmation',
  'reject_unknown_failed',
]);

function readableError(
  payload: ApiErrorPayload | RejectUnknownResult,
  fallback: string
): string {
  const record = payload as Record<string, unknown>;
  for (const key of ['message', 'output', 'detail', 'details']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (
    typeof record.error === 'string' &&
    record.error.trim() &&
    !FAILURE_CODE_VALUES.has(record.error.trim())
  ) {
    return record.error.trim();
  }
  return fallback;
}

function actionMessage(error: unknown): { code: string | null; message: string; fix: string | null } {
  if (error instanceof ApiError) {
    const payload = error.payload;
    return {
      code: error.code ?? (typeof payload.code === 'string' ? payload.code : null),
      message: readableError(payload, error.message),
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
  const [toggleResult, setToggleResult] = useState<{
    tone: 'success' | 'warning' | 'danger' | 'info';
    title: string;
    message?: string;
    fix?: string | null;
    pending?: boolean;
  } | null>(null);
  const [toggleWarnings, setToggleWarnings] = useState<NormalizedWarning[]>([]);

  const data = resource.data;

  const applyToggleSuccess = (result: RejectUnknownResult, enabled: boolean) => {
    setToggleWarnings(normalizeWarnings(result.warnings));
    const reloadFailed =
      result.ok === false ||
      result.code === 'reload_failed' ||
      result.code === 'nginx_reload_failed' ||
      (result.saved === true &&
        result.applied === false &&
        result.pendingApply?.reason === 'reload_failed');
    if (reloadFailed) {
      const message = readableError(
        result,
        'nginx reload failed after the catch-all was saved.'
      );
      setToggleResult({
        tone: 'danger',
        title: 'Saved but not applied — nginx did not reload',
        message,
        fix: typeof result.fix === 'string' ? result.fix : null,
        pending: true,
      });
      toast.error('Saved but not applied', message);
      resource.reload();
      return;
    }
    const stopped = result.pendingApply?.reason === 'nginx_stopped';
    if (stopped) {
      setToggleResult({
        tone: 'info',
        title: 'Saved; nginx is not running, it will use this when it starts',
        message:
          typeof result.message === 'string' && result.message
            ? result.message
            : 'The catch-all is saved and nginx will use it when it starts.',
        pending: true,
      });
      toast.info('Saved; nginx is not running, it will use this when it starts');
      resource.reload();
      return;
    }
    if (result.applied === true || result.reloaded === true) {
      setToggleResult({
        tone: 'success',
        title: 'Applied — nginx reloaded',
        message: enabled
          ? 'Unknown domains will be rejected by the catch-all default server.'
          : 'Reject unknown domains is off and the catch-all was removed.',
      });
      toast.success(
        'Applied — nginx reloaded',
        enabled
          ? 'The catch-all default server is written, tested and nginx reloaded.'
          : 'Reject unknown domains is off.'
      );
    } else {
      const message = enabled
        ? 'Nothing changed — the catch-all already matches the requested state.'
        : 'There was nothing to remove; the catch-all was already off. Nothing changed.';
      setToggleResult({
        tone: 'info',
        title: 'Nothing changed',
        message,
      });
      toast.info('Nothing changed', message);
    }
    resource.reload();
  };

  const toggle = async (enabled: boolean) => {
    if (!data || busy) return;
    setBusy(true);
    setActionError(null);
    setElevation(null);
    setToggleResult(null);
    setToggleWarnings([]);
    try {
      const result = await api.nginx.setRejectUnknown({ enabled });
      applyToggleSuccess(result, enabled);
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
            const result = await api.nginx.setRejectUnknown({
              enabled,
              confirmDisableDistroDefault: true,
            });
            applyToggleSuccess(result, enabled);
          } catch (retryError) {
            const retryElevation = elevationFrom(retryError);
            if (retryElevation) setElevation(retryElevation);
            else if (
              retryError instanceof ApiError &&
              (retryError.code === 'nginx_reload_failed' ||
                retryError.code === 'reload_failed' ||
                retryError.payload.pendingApply)
            ) {
              const payload = retryError.payload;
              const message = readableError(payload, retryError.message);
              setToggleWarnings(normalizeWarnings(payload.warnings));
              setToggleResult({
                tone: 'danger',
                title: 'Saved but not applied — nginx did not reload',
                message,
                fix: typeof payload.fix === 'string' ? payload.fix : null,
                pending: true,
              });
              resource.reload();
            } else {
              setActionError(retryError);
            }
          }
        }
      } else if (
        error instanceof ApiError &&
        (error.code === 'nginx_reload_failed' ||
          error.code === 'reload_failed' ||
          error.payload.pendingApply)
      ) {
        const payload = error.payload;
        const message = readableError(payload, error.message);
        setToggleWarnings(normalizeWarnings(payload.warnings));
        setToggleResult({
          tone: 'danger',
          title: 'Saved but not applied — nginx did not reload',
          message,
          fix: typeof payload.fix === 'string' ? payload.fix : null,
          pending: true,
        });
        resource.reload();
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

              {data.challengePath === false && (
                <InlineAlert tone="warning" title="Catch-all challenge path">
                  this catch-all closes the ACME challenge path; save/toggle it again or upgrade
                </InlineAlert>
              )}

              {elevation && (
                <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
              )}

              {toggleResult && (
                <InlineAlert tone={toggleResult.tone} title={toggleResult.title}>
                  {toggleResult.message && (
                    <p className="whitespace-pre-wrap break-words">{toggleResult.message}</p>
                  )}
                  {toggleResult.fix && (
                    <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                      <span className="font-medium">Fix:</span> {toggleResult.fix}
                    </p>
                  )}
                  {toggleResult.pending && (
                    <p className="mt-1.5 text-2xs text-faint">
                      Saved changes are not applied yet; use Reload nginx once the problem is
                      fixed.
                    </p>
                  )}
                </InlineAlert>
              )}

              {toggleWarnings.length > 0 && (
                <InlineAlert tone="warning" title="Nginx warnings">
                  <ul className="mt-1 space-y-0.5">
                    {toggleWarnings.map((warning, index) => (
                      <li key={`${index}:${warning.message}`} className="break-words">
                        {warning.message}
                        {warning.fix ? ` — ${warning.fix}` : ''}
                      </li>
                    ))}
                  </ul>
                </InlineAlert>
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
