import { useState, type ReactNode } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Download,
  Loader2,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Square,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { ServiceOperatorHelper } from '../../lib/types';
import { useService } from '../../app/ServiceProvider';
import { useConfirm, useResource } from '../../hooks/useResource';
import { Badge, type Tone } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { CopyButton } from '../ui/CopyButton';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { ErrorState, InlineAlert, Skeleton } from '../ui/States';
import { useToast } from '../ui/Toast';

type HelperAction = 'install' | 'start' | 'stop' | 'restart' | 'uninstall';

const NOT_INSTALLED_TEXT =
  'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).';

const ACTION_LABEL: Record<HelperAction, string> = {
  install: 'Install',
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
  uninstall: 'Uninstall',
};

const ACTION_CONFIRM: Record<
  HelperAction,
  { title: string; body: string; confirmLabel: string; tone: 'danger' | 'accent' }
> = {
  install: {
    title: 'Install the operator helper?',
    body: 'Registers the Easy DevOps operator helper scheduled task and creates its key under the data directory. PM2 apps, nginx and certificates are untouched.',
    confirmLabel: 'Install helper',
    tone: 'accent',
  },
  start: {
    title: 'Start the operator helper?',
    body: 'Starts the Easy DevOps operator helper scheduled task. PM2 apps, nginx and certificates are untouched.',
    confirmLabel: 'Start helper',
    tone: 'accent',
  },
  stop: {
    title: 'Stop the operator helper?',
    body: 'Stops the Easy DevOps operator helper task. PM2 apps, nginx and certificates keep running; helper-backed service actions wait until it is started again.',
    confirmLabel: 'Stop helper',
    tone: 'danger',
  },
  restart: {
    title: 'Restart the operator helper?',
    body: 'Restarts the Easy DevOps operator helper task and briefly drops its helper connection. PM2 apps, nginx and certificates are untouched.',
    confirmLabel: 'Restart helper',
    tone: 'danger',
  },
  uninstall: {
    title: 'Uninstall the operator helper?',
    body: 'Ends and deletes the EasyDevOps-OperatorHelper scheduled task and removes the helper files: the key, the pipe host script and its status. PM2 apps, nginx and certificates are untouched.',
    confirmLabel: 'Uninstall helper',
    tone: 'danger',
  },
};

function helperBadge(helper: ServiceOperatorHelper): { label: string; tone: Tone; icon: ReactNode } {
  if (helper.running || helper.state === 'running') {
    return {
      label: 'Running',
      tone: 'ok',
      icon: <CheckCircle2 className="size-3" aria-hidden="true" />,
    };
  }
  if (helper.state === 'failed') {
    return {
      label: 'Failed',
      tone: 'bad',
      icon: <XCircle className="size-3" aria-hidden="true" />,
    };
  }
  if (helper.state === 'version_mismatch') {
    return {
      label: 'Version mismatch',
      tone: 'bad',
      icon: <AlertCircle className="size-3" aria-hidden="true" />,
    };
  }
  if (helper.state === 'stopped' || (helper.installed && !helper.running)) {
    return {
      label: helper.installed ? 'Stopped' : 'Not installed',
      tone: helper.installed ? 'warn' : 'neutral',
      icon: <Square className="size-3" aria-hidden="true" />,
    };
  }
  return {
    label: 'Not installed',
    tone: 'neutral',
    icon: <Circle className="size-3" aria-hidden="true" />,
  };
}

function actionFailure(error: unknown): { message: string; fix: string | null } {
  if (error instanceof ApiError) {
    const payload = error.payload;
    return {
      message:
        typeof payload.message === 'string' && payload.message
          ? payload.message
          : typeof payload.error === 'string' && payload.error
            ? payload.error
            : typeof payload.detail === 'string' && payload.detail
              ? payload.detail
              : error.message,
      fix: typeof payload.fix === 'string' && payload.fix ? payload.fix : null,
    };
  }
  return {
    message: error instanceof Error ? error.message : 'The operator helper action failed.',
    fix: null,
  };
}

/**
 * 1.4.11 Part A: the Windows Server operator helper panel. Renders the
 * server's own status `text` and state badge (icon + word), the five actions
 * through POST /api/service/operator-helper/:action, and the log tail from
 * GET /api/service/operator-helper/logs. A 403 elevation_required shows the
 * exact command to run in an Administrator PowerShell — never a fake success.
 */
export function OperatorHelperPanel({
  helper,
}: {
  helper: ServiceOperatorHelper | null | undefined;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const { reload: reloadService } = useService();
  const [busy, setBusy] = useState<HelperAction | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [failure, setFailure] = useState<{ message: string; fix: string | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const logs = useResource(
    (signal) => api.service.operatorHelperLogs(200, signal),
    [logsOpen],
    { enabled: logsOpen }
  );

  if (!helper) return null;

  if (!helper.supported) {
    return (
      <div className="rounded-md border border-line bg-raised/30 px-3 py-2.5 text-xs text-muted">
        <p className="font-medium text-ink">Operator helper</p>
        <p className="mt-0.5 break-words">
          {helper.text || 'The operator helper is only for Windows Server installs.'}
        </p>
        <p className="mt-1 text-2xs text-faint">
          It is only used on Windows Server installs where the background service runs nginx and
          PM2; Linux and Windows Personal installs do not need it.
        </p>
      </div>
    );
  }

  const badge = helperBadge(helper);
  const statusText =
    helper.text || (helper.state === 'not_installed' ? NOT_INSTALLED_TEXT : `Operator helper: ${helper.state}`);

  const run = async (action: HelperAction) => {
    if (busy) return;
    setBusy(action);
    setElevation(null);
    setFailure(null);
    setNote(null);
    try {
      const result = await api.service.operatorHelperAction(action);
      if (result.ok === false) {
        setFailure({
          message:
            (typeof result.error === 'string' && result.error) ||
            (typeof result.message === 'string' && result.message) ||
            `The operator helper '${action}' action failed.`,
          fix: typeof result.fix === 'string' ? result.fix : null,
        });
        return;
      }
      setNote(
        typeof result.text === 'string' && result.text
          ? result.text
          : `The operator helper '${action}' action finished.`
      );
      toast.success(`Operator helper: ${ACTION_LABEL[action].toLowerCase()}`, result.text || undefined);
      reloadService();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else {
        setFailure(actionFailure(error));
        reloadService();
      }
    } finally {
      setBusy(null);
    }
  };

  const requestAction = async (action: HelperAction) => {
    if (busy) return;
    const copy = ACTION_CONFIRM[action];
    const ok = await confirm({
      title: copy.title,
      body: copy.body,
      confirmLabel: copy.confirmLabel,
      cancelLabel: 'Cancel',
      tone: copy.tone,
    });
    if (!ok) return;
    await run(action);
  };

  return (
    <div className="space-y-3">
      <div className="rounded-md border border-line bg-raised/30 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-ink">Operator helper</h3>
            <Badge tone={badge.tone}>
              {badge.icon}
              {badge.label}
            </Badge>
            {helper.version && (
              <span className="font-mono text-2xs text-muted">
                v{helper.version}
                {helper.expectedVersion && helper.version !== helper.expectedVersion
                  ? ` (expected v${helper.expectedVersion})`
                  : ''}
              </span>
            )}
          </div>
          <Button
            variant="secondary"
            size="sm"
            icon={<ScrollText className="size-3.5" aria-hidden="true" />}
            onClick={() => setLogsOpen(true)}
          >
            Logs
          </Button>
        </div>

        <p className="mt-2 break-words text-xs text-muted">{statusText}</p>
        {helper.fix && (
          <p className="mt-1.5 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
            <span className="font-medium">Fix:</span> {helper.fix}
          </p>
        )}
        {helper.lastError && !helper.running && (
          <p className="mt-1.5 break-words font-mono text-2xs text-bad">{helper.lastError}</p>
        )}
        {helper.running && !helper.serviceConnected && (
          <p className="mt-1.5 text-2xs text-warn">
            The Easy DevOps service is not connected to the operator helper yet.
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Button
            variant={helper.installed ? 'secondary' : 'primary'}
            size="sm"
            loading={busy === 'install'}
            disabled={busy !== null}
            icon={<Download className="size-3.5" aria-hidden="true" />}
            onClick={() => void requestAction('install')}
          >
            Install
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={busy === 'start'}
            disabled={busy !== null}
            icon={<Play className="size-3.5" aria-hidden="true" />}
            onClick={() => void requestAction('start')}
          >
            Start
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={busy === 'stop'}
            disabled={busy !== null}
            icon={<Square className="size-3.5" aria-hidden="true" />}
            onClick={() => void requestAction('stop')}
          >
            Stop
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={busy === 'restart'}
            disabled={busy !== null}
            icon={<RotateCw className="size-3.5" aria-hidden="true" />}
            onClick={() => void requestAction('restart')}
          >
            Restart
          </Button>
          <Button
            variant="dangerGhost"
            size="sm"
            loading={busy === 'uninstall'}
            disabled={busy !== null}
            icon={<Trash2 className="size-3.5" aria-hidden="true" />}
            onClick={() => void requestAction('uninstall')}
          >
            Uninstall
          </Button>
        </div>
        <p className="mt-2 text-2xs text-faint">
          Install, start, stop, restart and uninstall run with administrator rights. The dashboard
          cannot elevate itself, so an action that needs elevation shows the exact command instead.
        </p>
      </div>

      {elevation && <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />}
      {failure && (
        <InlineAlert tone="danger" title="The operator helper action failed">
          <p className="whitespace-pre-wrap break-words">{failure.message}</p>
          {failure.fix && (
            <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
              <span className="font-medium">Fix:</span> {failure.fix}
            </p>
          )}
        </InlineAlert>
      )}
      {note && (
        <InlineAlert tone="info" title="Operator helper result">
          <p className="break-words">{note}</p>
        </InlineAlert>
      )}

      <Modal
        open={logsOpen}
        onClose={() => setLogsOpen(false)}
        title="Operator helper logs"
        description="The tail of the operator helper log."
        size="lg"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              loading={logs.loading}
              icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
              onClick={logs.reload}
            >
              Refresh
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setLogsOpen(false)}>
              Close
            </Button>
          </>
        }
      >
        {logs.error && !logs.data ? (
          <ErrorState
            error={logs.error}
            title="Could not read the operator helper logs"
            onRetry={logs.reload}
            className="border-0"
          />
        ) : !logs.data ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted" aria-busy="true">
            <Loader2 className="spin size-4" aria-hidden="true" />
            Reading the helper log…
          </div>
        ) : logs.data.text.trim() || logs.data.lines.length > 0 ? (
          <div className="space-y-2">
            <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas p-3 font-mono text-2xs leading-relaxed text-muted">
              {logs.data.text.trim() || logs.data.lines.join('\n')}
            </pre>
            <CopyButton
              value={logs.data.text.trim() || logs.data.lines.join('\n')}
              label="Copy helper logs"
              withText
            />
          </div>
        ) : (
          <p className="text-xs text-muted">
            {logs.data.note || 'No operator helper log lines yet.'}
          </p>
        )}
      </Modal>
    </div>
  );
}

// Keep the skeleton import referenced for callers that render the panel while
// the first /api/service read is in flight.
export function OperatorHelperPanelSkeleton() {
  return (
    <div className="space-y-2">
      <Skeleton className="h-9 rounded-md" />
      <Skeleton className="h-8 rounded-md" />
    </div>
  );
}
