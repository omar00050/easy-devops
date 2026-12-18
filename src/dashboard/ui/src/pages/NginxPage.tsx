import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, RefreshCw, Server } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { NginxCommandResult, NginxStatus } from '../lib/types';
import { cn } from '../lib/cn';
import {
  useConfirm,
  useDocumentTitle,
  useRefreshOnVisible,
  useResource,
} from '../hooks/useResource';
import { useLocalChange } from '../hooks/useLocalChange';
import { useLogStream } from '../hooks/useLogStream';
import { useRealtime } from '../app/RealtimeProvider';
import { PageHeader } from '../components/layout/PageHeader';
import { Card, CardBody } from '../components/ui/Card';
import { Badge, StatusDot } from '../components/ui/Badge';
import { Button, IconButton } from '../components/ui/Button';
import { ContentTransition } from '../components/ui/ContentTransition';
import { CopyButton } from '../components/ui/CopyButton';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../components/ui/ElevationCallout';
import {
  ErrorState,
  InlineAlert,
  PageSkeleton,
  Skeleton,
} from '../components/ui/States';
import { Tabs, TabPanel } from '../components/ui/Tabs';
import { useToast } from '../components/ui/Toast';
import { ConfigEditor } from '../components/nginx/ConfigEditor';
import { RejectUnknownPanel } from '../components/nginx/RejectUnknownPanel';
import { PendingApplyBanner } from '../components/nginx/PendingApplyBanner';
import { NginxOwnerPanel } from '../components/nginx/NginxOwnerPanel';
import { ConflictsPanel } from '../components/nginx/ConflictsPanel';
import { useService } from '../app/ServiceProvider';

type NginxAction = 'start' | 'stop' | 'restart' | 'reload' | 'test';
type NginxTab = 'general' | 'advanced';

const NGINX_TABS = [
  { id: 'general', label: 'General' },
  { id: 'advanced', label: 'Advanced' },
];

const ACTION_LABEL: Record<NginxAction, string> = {
  start: 'Start nginx',
  stop: 'Stop nginx',
  restart: 'Restart nginx',
  reload: 'Reload nginx',
  test: 'Test configuration',
};

const NGINX_ACTIONS: Record<NginxAction, () => Promise<NginxCommandResult>> = {
  start: () => api.nginx.start(),
  stop: () => api.nginx.stop(),
  restart: () => api.nginx.restart(),
  reload: () => api.nginx.reload(),
  test: () => api.nginx.test(),
};

function actionErrorOutput(error: unknown): string {
  if (error instanceof ApiError) {
    if (typeof error.payload.output === 'string' && error.payload.output) {
      return error.payload.output;
    }
    if (typeof error.payload.error === 'string' && error.payload.error) {
      return error.payload.error;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : 'The action failed.';
}

function lineClass(line: string): string {
  if (/\[(error|crit|emerg|alert)\]/i.test(line)) return 'text-bad';
  if (/\[warn(ing)?\]/i.test(line)) return 'text-warn';
  return 'text-muted';
}

export function NginxPage() {
  useDocumentTitle('Nginx');
  const toast = useToast();
  const confirm = useConfirm();
  const { nginxStatus: liveStatus, connectionError } = useRealtime();
  const { service, reload: reloadService } = useService();

  const statusResource = useResource<NginxStatus>((signal) => api.nginx.status(signal));
  const [refreshToken, setRefreshToken] = useState(0);
  const editorDraft = useRef<{ dirty: boolean; filename: string | null }>({
    dirty: false,
    filename: null,
  });
  const onEditorDraft = useCallback((dirty: boolean, filename: string | null) => {
    editorDraft.current = { dirty, filename };
  }, []);

  const [status, setStatus] = useState<NginxStatus | null>(null);
  const [busy, setBusy] = useState<NginxAction | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [tab, setTab] = useState<NginxTab>('general');
  const [actionResult, setActionResult] = useState<{
    action: NginxAction;
    ok: boolean;
    output: string;
    warnings: string[];
  } | null>(null);

  const logs = useLogStream('error', { limit: 300 });
  const logBoxRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);

  useEffect(() => {
    if (statusResource.data) setStatus(statusResource.data);
  }, [statusResource.data]);

  useEffect(() => {
    if (liveStatus) setStatus(liveStatus);
  }, [liveStatus]);

  useEffect(() => {
    const element = logBoxRef.current;
    if (element && autoScroll) element.scrollTop = element.scrollHeight;
  }, [logs.lines, autoScroll]);

  const reloadAll = () => {
    statusResource.reload();
    reloadService();
    setRefreshToken((value) => value + 1);
  };

  const changeTab = async (next: string) => {
    if (next === tab) return;
    if (tab === 'advanced' && editorDraft.current.dirty) {
      const name = editorDraft.current.filename ?? 'this file';
      const ok = await confirm({
        title: `Discard your unsaved changes to ${name}?`,
        body: 'The raw nginx configuration has edits that were not saved.',
        confirmLabel: 'Discard',
        cancelLabel: 'Cancel',
        tone: 'danger',
      });
      if (!ok) return;
    }
    setTab(next as NginxTab);
  };

  useRefreshOnVisible(reloadAll);
  useLocalChange('nginx', reloadAll);

  const runAction = async (action: NginxAction) => {
    if (busy) return;
    if (action === 'stop' || action === 'restart') {
      const ok = await confirm({
        title: action === 'stop' ? 'Stop nginx?' : 'Restart nginx?',
        body:
          action === 'stop'
            ? 'Every site nginx serves goes offline until it is started again.'
            : 'Open connections are dropped for a moment while nginx restarts.',
        confirmLabel: action === 'stop' ? 'Stop nginx' : 'Restart nginx',
        tone: 'danger',
      });
      if (!ok) return;
    }

    setBusy(action);
    setActionResult(null);
    setElevation(null);
    try {
      const result = await NGINX_ACTIONS[action]();
      const ok =
        result.success !== false &&
        result.ok !== false &&
        result.code !== 'reload_failed' &&
        !(typeof result.error === 'string' && result.error);
      const warnings = Array.isArray(result.warnings) ? result.warnings.map(String) : [];
      const output = result.output ?? '';
      setActionResult({ action, ok, output, warnings });
      if (ok) {
        toast.success(
          `${ACTION_LABEL[action]} succeeded`,
          action === 'test'
            ? warnings.length > 0
              ? `nginx -t accepted the configuration with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}.`
              : 'nginx -t accepted the configuration.'
            : undefined
        );
        if (action !== 'test') {
          statusResource.reload();
          reloadService();
        }
      } else {
        toast.error(
          `${ACTION_LABEL[action]} failed`,
          result.error || output || undefined
        );
      }
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else {
        const output = actionErrorOutput(error);
        setActionResult({ action, ok: false, output, warnings: [] });
        toast.error(`${ACTION_LABEL[action]} failed`, output);
      }
    } finally {
      setBusy(null);
    }
  };

  const running = Boolean(status?.running);
  const stateBadge = status?.error
    ? { tone: 'bad' as const, label: 'Error' }
    : running
      ? { tone: 'ok' as const, label: 'Running' }
      : { tone: 'neutral' as const, label: 'Stopped' };
  const statusReady = status !== null || statusResource.error !== null;
  const logsValue = logs.lines.join('\n');

  return (
    <>
      <PageHeader
        title="Nginx"
        description="Service controls, unknown-host protection, configuration files and the error log, without leaving the dashboard."
        actions={
          <Button
            variant="secondary"
            size="sm"
            loading={statusResource.loading}
            icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
            onClick={() => {
              reloadAll();
              logs.restart();
            }}
          >
            Refresh
          </Button>
        }
      />

      <ContentTransition
        transitionKey="page"
        ready={statusReady}
        skeleton={
          <PageSkeleton>
            <Skeleton className="h-24 rounded-lg" />
            <Skeleton className="h-64 rounded-lg" />
            <Skeleton className="h-[570px] rounded-lg" />
          </PageSkeleton>
        }
      >
        {statusResource.error && !status ? (
          <ErrorState error={statusResource.error} onRetry={statusResource.reload} />
        ) : status ? (
          <div className="space-y-5">
            <PendingApplyBanner
              pending={statusResource.data?.pendingApply ?? service?.pendingNginxApply ?? null}
              onReloaded={() => {
                statusResource.reload();
                reloadService();
              }}
            />
            {statusResource.error && status && (
              <div className="rounded-md border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-xs text-muted">
                Showing the last known status. {statusResource.error.message}{' '}
                <button
                  type="button"
                  className="font-medium text-ink underline-offset-2 hover:underline"
                  onClick={statusResource.reload}
                >
                  Try again
                </button>
              </div>
            )}

            {elevation && (
              <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
            )}

            <Tabs
              items={NGINX_TABS}
              value={tab}
              onChange={(id) => void changeTab(id)}
              ariaLabel="Nginx sections"
            />

            <TabPanel id="general" value={tab}>
              <div className="space-y-5">
                <NginxOwnerPanel
                  refreshToken={refreshToken}
                  onChanged={() => {
                    statusResource.reload();
                    reloadService();
                  }}
                />

                <Card className="overflow-hidden">
                  <div
                    className={cn('h-0.5 w-full', running ? 'bg-ok/60' : 'bg-bad/60')}
                    aria-hidden="true"
                  />
                  <CardBody className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-center gap-3.5">
                      <div className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-line bg-raised">
                        <Server className="size-5 text-ink" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-base font-semibold text-ink">
                            {running ? 'nginx is running' : 'nginx is stopped'}
                          </h2>
                          <Badge tone={stateBadge.tone} dot>
                            {stateBadge.label}
                          </Badge>
                          {status?.pid !== null && status?.pid !== undefined && running && (
                            <Badge tone="neutral" className="tabular-nums">
                              pid {status.pid}
                            </Badge>
                          )}
                        </div>
                        <p className="mt-0.5 font-mono text-xs text-muted">
                          {status?.version ?? 'Version unavailable'}
                        </p>
                        {status?.error && <p className="mt-1 text-xs text-bad">{status.error}</p>}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {running ? (
                        <>
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busy === 'reload'}
                            disabled={busy !== null && busy !== 'reload'}
                            onClick={() => runAction('reload')}
                          >
                            Reload
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busy === 'restart'}
                            disabled={busy !== null && busy !== 'restart'}
                            onClick={() => runAction('restart')}
                          >
                            Restart
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            loading={busy === 'stop'}
                            disabled={busy !== null && busy !== 'stop'}
                            onClick={() => runAction('stop')}
                          >
                            Stop
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={busy === 'start'}
                          disabled={busy !== null && busy !== 'start'}
                          onClick={() => runAction('start')}
                        >
                          Start nginx
                        </Button>
                      )}
                      <span className="mx-0.5 hidden h-6 w-px bg-line sm:block" aria-hidden="true" />
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={busy === 'test'}
                        disabled={busy !== null && busy !== 'test'}
                        onClick={() => runAction('test')}
                      >
                        Test config
                      </Button>
                    </div>
                  </CardBody>

                  {actionResult && (
                    <div className="space-y-2 border-t border-line px-4 py-3 sm:px-5">
                      <InlineAlert
                        tone={actionResult.ok ? 'success' : 'danger'}
                        title={`${ACTION_LABEL[actionResult.action]} ${
                          actionResult.ok ? 'succeeded' : 'failed'
                        }`}
                      >
                        {actionResult.output && (
                          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs">
                            {actionResult.output}
                          </pre>
                        )}
                      </InlineAlert>
                      {actionResult.warnings.length > 0 && (
                        <InlineAlert
                          tone="warning"
                          title={`nginx accepted the configuration with ${actionResult.warnings.length} warning${
                            actionResult.warnings.length === 1 ? '' : 's'
                          }`}
                        >
                          <ul className="mt-1 space-y-0.5">
                            {actionResult.warnings.map((warning, index) => (
                              <li
                                key={`${index}:${warning}`}
                                className="whitespace-pre-wrap break-all font-mono text-2xs"
                              >
                                {warning}
                              </li>
                            ))}
                          </ul>
                        </InlineAlert>
                      )}
                    </div>
                  )}
                </Card>

                <RejectUnknownPanel refreshToken={refreshToken} />

                <ConflictsPanel
                  refreshToken={refreshToken}
                  onResolved={() => {
                    statusResource.reload();
                    reloadService();
                  }}
                />

                <Card className="overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 sm:px-5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-semibold text-ink">Error log</h2>
                      <span className="inline-flex items-center gap-1.5 text-2xs text-faint">
                        <StatusDot
                          tone={logs.paused ? 'warn' : logs.connected ? 'ok' : 'neutral'}
                          pulse={!logs.paused && logs.connected}
                        />
                        {logs.paused ? 'Paused' : logs.connected ? 'Live' : 'Connecting…'}
                      </span>
                      {logs.paused && logs.missed > 0 && (
                        <Badge tone="warn" className="tabular-nums">
                          {logs.missed} new
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {logsValue && <CopyButton value={logsValue} label="Copy lines" withText />}
                      <IconButton
                        label={logs.paused ? 'Resume the log stream' : 'Pause the log stream'}
                        size="sm"
                        onClick={() => logs.setPaused(!logs.paused)}
                      >
                        {logs.paused ? (
                          <Play className="size-3.5" aria-hidden="true" />
                        ) : (
                          <Pause className="size-3.5" aria-hidden="true" />
                        )}
                      </IconButton>
                      <IconButton
                        label="Clear the log view"
                        size="sm"
                        onClick={logs.clear}
                        disabled={logs.lines.length === 0}
                      >
                        <RefreshCw className="size-3.5 rotate-45" aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>

                  <div
                    ref={logBoxRef}
                    aria-label="Recent nginx error log"
                    onScroll={(event) => {
                      const element = event.currentTarget;
                      setAutoScroll(
                        element.scrollHeight - element.scrollTop - element.clientHeight < 40
                      );
                    }}
                    className="h-64 overflow-y-auto bg-canvas px-4 py-3 font-mono text-2xs leading-relaxed sm:px-5"
                  >
                    {!logs.connected && logs.lines.length === 0 ? (
                      <p className="text-faint">Waiting for the live stream…</p>
                    ) : logs.lines.length === 0 ? (
                      <p className="text-faint">No errors logged.</p>
                    ) : (
                      logs.lines.map((line, index) => (
                        <div
                          key={index}
                          className={cn('whitespace-pre-wrap break-all py-0.5', lineClass(line))}
                        >
                          {line}
                        </div>
                      ))
                    )}
                  </div>

                  {connectionError && (
                    <div className="border-t border-line px-4 py-2 text-2xs text-muted sm:px-5">
                      The live log stream is disconnected. New lines appear once the dashboard
                      socket reconnects.{' '}
                      <button
                        type="button"
                        className="font-medium text-ink underline-offset-2 hover:underline"
                        onClick={logs.restart}
                      >
                        Try again
                      </button>
                    </div>
                  )}
                </Card>
              </div>
            </TabPanel>

            <TabPanel id="advanced" value={tab}>
              <ConfigEditor
                refreshToken={refreshToken}
                onDraftChange={onEditorDraft}
                onSaved={() => {
                  statusResource.reload();
                  reloadService();
                }}
              />
            </TabPanel>
          </div>
        ) : null}
      </ContentTransition>
    </>
  );
}
