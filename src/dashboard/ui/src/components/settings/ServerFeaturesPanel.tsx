import { useState } from 'react';
import { api, ApiError } from '../../lib/api';
import type {
  ServerFeatureAction,
  ServerFeaturePlan,
  ServerFeatureResultStep,
  ServerFeaturesState,
} from '../../lib/types';
import { useService } from '../../app/ServiceProvider';
import { useConfirm, useResource } from '../../hooks/useResource';
import { Badge, type Tone } from '../ui/Badge';
import { Button } from '../ui/Button';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { InlineAlert, Skeleton } from '../ui/States';
import { useToast } from '../ui/Toast';

const FEATURE_ROWS: Array<{ key: keyof ServerFeaturesState; label: string }> = [
  { key: 'operatorHelper', label: 'Operator helper' },
  { key: 'nginxManagedByService', label: 'nginx is managed by the service' },
  { key: 'nginxStartWithService', label: 'Start nginx with the service' },
  { key: 'nginxOwner', label: 'nginx owner' },
  { key: 'startupEntries', label: 'nginx Startup entries' },
];

interface ActionOutcome {
  action: ServerFeatureAction;
  steps: ServerFeatureResultStep[];
  failed: number | null;
  error: string | null;
  fix: string | null;
}

function planSummary(plan: ServerFeaturePlan | undefined, fallback: string): string {
  if (plan) {
    if (typeof plan.summary === 'string' && plan.summary.trim()) return plan.summary;
    if (Array.isArray(plan.lines) && plan.lines.length > 0) return plan.lines.join('\n');
  }
  return fallback;
}

function stepTone(status: ServerFeatureResultStep['status']): Tone {
  if (status === 'ok') return 'ok';
  if (status === 'failed') return 'bad';
  return 'neutral';
}

function failureDetails(error: unknown): {
  message: string;
  fix: string | null;
  steps: ServerFeatureResultStep[];
} {
  if (error instanceof ApiError) {
    const payload = error.payload;
    const rawSteps = (payload as { steps?: unknown }).steps;
    const steps = Array.isArray(rawSteps)
      ? rawSteps.flatMap((entry): ServerFeatureResultStep[] => {
          if (!entry || typeof entry !== 'object') return [];
          const step = entry as Partial<ServerFeatureResultStep>;
          if (
            typeof step.id !== 'string' ||
            typeof step.title !== 'string' ||
            (step.status !== 'ok' && step.status !== 'skipped' && step.status !== 'failed')
          ) {
            return [];
          }
          return [
            {
              id: step.id,
              title: step.title,
              status: step.status,
              message: typeof step.message === 'string' ? step.message : '',
              fix: typeof step.fix === 'string' && step.fix ? step.fix : null,
            },
          ];
        })
      : [];
    const message =
      typeof payload.message === 'string' && payload.message
        ? payload.message
        : typeof payload.error === 'string' && payload.error
          ? payload.error
          : typeof payload.detail === 'string' && payload.detail
            ? payload.detail
            : error.message || 'The Windows Server feature action failed.';
    return {
      message,
      fix: typeof payload.fix === 'string' && payload.fix ? payload.fix : null,
      steps,
    };
  }
  return {
    message: error instanceof Error ? error.message : 'The Windows Server feature action failed.',
    fix: null,
    steps: [],
  };
}

/**
 * 1.4.12 Part C: the Windows Server features panel inside Settings → General →
 * Background service. Reads GET /api/server/features, shows each feature's
 * state, and offers "Enable all Windows Server features" and "Undo all" only
 * after a confirmation dialog that shows the server's plan summary. The
 * dashboard never elevates: a 403 elevation_required shows the exact command
 * and shell in ElevationCallout, and every per-step result stays visible.
 */
export function ServerFeaturesPanel() {
  const toast = useToast();
  const confirm = useConfirm();
  const { reload: reloadService } = useService();
  const features = useResource((signal) => api.server.features(signal), []);
  const [busy, setBusy] = useState<ServerFeatureAction | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);

  if (!features.data) {
    if (features.loading) {
      return (
        <div className="space-y-2">
          <Skeleton className="h-9 rounded-md" />
          <Skeleton className="h-8 rounded-md" />
        </div>
      );
    }
    if (!features.error) return null;
    const fetchFailure = failureDetails(features.error);
    return (
      <InlineAlert
        tone="danger"
        title="Could not read the Windows Server features"
        action={
          <Button variant="secondary" size="sm" onClick={features.reload}>
            Retry
          </Button>
        }
      >
        <p className="break-words">{fetchFailure.message}</p>
        {fetchFailure.fix && (
          <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
            <span className="font-medium">Fix:</span> {fetchFailure.fix}
          </p>
        )}
      </InlineAlert>
    );
  }

  const snapshot = features.data;
  if (!snapshot.supported) return null;

  const run = async (action: ServerFeatureAction) => {
    if (busy) return;
    setBusy(action);
    setElevation(null);
    setOutcome(null);
    try {
      const result =
        action === 'undo' ? await api.server.undo(true) : await api.server.enableAll(true);
      const steps = Array.isArray(result.steps) ? result.steps : [];
      if (result.ok === false) {
        const failed =
          typeof result.failed === 'number'
            ? result.failed
            : steps.filter((step) => step.status === 'failed').length;
        setOutcome({
          action,
          steps,
          failed,
          error:
            (typeof result.error === 'string' && result.error) ||
            `${failed} of ${steps.length} steps failed; the others ran independently.`,
          fix: typeof result.fix === 'string' && result.fix ? result.fix : null,
        });
        return;
      }
      setOutcome({
        action,
        steps,
        failed: typeof result.failed === 'number' ? result.failed : 0,
        error: null,
        fix: null,
      });
      toast.success(
        action === 'undo' ? 'Windows Server features undone' : 'Windows Server features enabled'
      );
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else {
        const details = failureDetails(error);
        setOutcome({
          action,
          steps: details.steps,
          failed: details.steps.filter((step) => step.status === 'failed').length || null,
          error: details.message,
          fix: details.fix,
        });
      }
    } finally {
      setBusy(null);
      reloadService();
      features.reload();
    }
  };

  const requestAction = async (action: ServerFeatureAction) => {
    if (busy) return;
    const plan = action === 'undo' ? snapshot.plans?.undo : snapshot.plans?.enableAll;
    const summary = planSummary(plan, snapshot.text);
    const ok = await confirm({
      title:
        action === 'undo'
          ? 'Undo all Windows Server features?'
          : 'Enable all Windows Server features?',
      body: <p className="whitespace-pre-wrap break-words">{summary}</p>,
      confirmLabel: action === 'undo' ? 'Undo all' : 'Enable all',
      cancelLabel: 'Cancel',
      tone: action === 'undo' ? 'danger' : 'accent',
    });
    if (!ok) return;
    await run(action);
  };

  const refreshFailure = features.error ? failureDetails(features.error) : null;

  return (
    <div className="space-y-3">
      {refreshFailure && (
        <InlineAlert tone="danger" title="Could not refresh the Windows Server features">
          <p className="break-words">{refreshFailure.message}</p>
          {refreshFailure.fix && (
            <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
              <span className="font-medium">Fix:</span> {refreshFailure.fix}
            </p>
          )}
        </InlineAlert>
      )}

      <div className="rounded-md border border-line bg-raised/30 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-ink">Windows Server features</h3>
            {snapshot.allOn && <Badge tone="ok">All on</Badge>}
          </div>
        </div>
        <p className="mt-1 text-xs text-muted">
          The optional Windows Server features for the background service. Steps run
          independently; a failed step leaves the others running.
        </p>

        <ul className="mt-2.5 space-y-1.5">
          {FEATURE_ROWS.map(({ key, label }) => {
            const feature = snapshot.features[key];
            if (!feature) return null;
            return (
              <li
                key={key}
                className="rounded border border-line/70 bg-surface px-2.5 py-1.5 text-2xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink">{label}</span>
                  <Badge tone={feature.on ? 'ok' : 'neutral'}>{feature.on ? 'On' : 'Off'}</Badge>
                </div>
                <p className="mt-1 break-words text-muted">{feature.text}</p>
                {typeof feature.fix === 'string' && feature.fix && (
                  <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                    <span className="font-medium">Fix:</span> {feature.fix}
                  </p>
                )}
              </li>
            );
          })}
        </ul>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Button
            variant="primary"
            size="sm"
            loading={busy === 'enableAll'}
            disabled={busy !== null || !snapshot.capabilities.enableAll}
            onClick={() => void requestAction('enableAll')}
          >
            Enable all Windows Server features
          </Button>
          <Button
            variant="dangerGhost"
            size="sm"
            loading={busy === 'undo'}
            disabled={busy !== null || !snapshot.capabilities.undo}
            onClick={() => void requestAction('undo')}
          >
            Undo all
          </Button>
        </div>
        <p className="mt-2 text-2xs text-faint">
          Enabling and undoing need an Administrator PowerShell. The dashboard cannot elevate
          itself, so a refused action shows the exact command instead.
        </p>
      </div>

      {elevation && <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />}

      {outcome && (
        <div className="space-y-2">
          {outcome.error && (
            <InlineAlert
              tone="danger"
              title={outcome.action === 'undo' ? 'Undo all did not finish' : 'Enable all did not finish'}
            >
              <p className="whitespace-pre-wrap break-words">{outcome.error}</p>
              {outcome.fix && (
                <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                  <span className="font-medium">Fix:</span> {outcome.fix}
                </p>
              )}
            </InlineAlert>
          )}

          {outcome.steps.length > 0 && (
            <div className="rounded-md border border-line bg-raised/30 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-xs font-semibold text-ink">
                  {outcome.action === 'undo' ? 'Undo all steps' : 'Enable all steps'}
                </h4>
                {outcome.failed !== null && outcome.failed > 0 && (
                  <Badge tone="bad">{outcome.failed} failed</Badge>
                )}
              </div>
              <ul className="mt-2 space-y-1">
                {outcome.steps.map((step, index) => (
                  <li
                    key={`${step.id}:${index}`}
                    className="rounded border border-line/70 bg-surface px-2.5 py-1.5 text-2xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={stepTone(step.status)}>{step.status}</Badge>
                      <span className="min-w-0 flex-1 break-words font-medium text-ink">
                        {step.title}
                      </span>
                    </div>
                    {step.message && (
                      <p className="mt-1 break-words text-muted">{step.message}</p>
                    )}
                    {step.fix && (
                      <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                        <span className="font-medium">Fix:</span> {step.fix}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
