import type { ServiceStatus } from '../../lib/types';
import { useService } from '../../app/ServiceProvider';
import { InlineAlert } from '../ui/States';
import { NginxOwnerPanel } from '../nginx/NginxOwnerPanel';
import { OperatorHelperPanel } from './OperatorHelperPanel';
import { RebootReadiness } from './RebootReadiness';
import { ServerFeaturesPanel } from './ServerFeaturesPanel';

function pm2BootLabel(pm2Boot: string | null | undefined): string {
  if (pm2Boot === 'pm2-startup') return 'pm2 startup';
  if (pm2Boot === 'daemon') return 'restored by Easy DevOps';
  return 'not recorded';
}

/**
 * The 1.4.10 facts from GET /api/service shown wherever the background service
 * is shown (Settings → General → Background service and Processes):
 * `configDirAccess` failures, `operatorConfigAccess`, failing renewals and
 * how PM2 apps come back at boot.
 */
export function ServiceOperatorStatus({ service }: { service: ServiceStatus | null }) {
  const { reload: reloadService } = useService();
  if (!service) return null;

  const dirAccess = service.configDirAccess ?? null;
  const failures = dirAccess?.failures ?? [];
  const operator = service.operatorConfigAccess ?? null;
  const failing = service.failingRenewals ?? [];

  const operatorFailedDirs = operator?.dirs.filter((entry) => entry.status === 'failed') ?? [];
  const operatorReason = operator
    ? operatorFailedDirs.length > 0
      ? operatorFailedDirs
          .map((entry) => `${entry.dir}: ${entry.reason ?? 'the grant failed'}`)
          .join('; ')
      : operator.reason ?? 'the folder access could not be granted'
    : '';

  return (
    <div className="space-y-3">
      {failures.map((failure) => (
        <InlineAlert
          key={failure.dir}
          tone="danger"
          title={`This dashboard cannot write ${failure.dir}`}
        >
          <p className="break-words">
            {dirAccess?.fix ??
              'Run this dashboard from an Administrator PowerShell, or once: ezz service repair from an Administrator PowerShell, which gives your account access.'}
          </p>
          {failure.code && (
            <p className="mt-1 font-mono text-2xs text-faint">
              {failure.code}
              {failure.op ? ` · ${failure.op}` : ''}
            </p>
          )}
        </InlineAlert>
      ))}

      {failures.length === 0 && dirAccess && dirAccess.ok === false && dirAccess.fix && (
        <InlineAlert tone="warning" title="This dashboard cannot write the nginx and SSL folders">
          <p className="break-words">{dirAccess.fix}</p>
        </InlineAlert>
      )}

      {operator && (
        <div
          className={
            operator.ok
              ? 'rounded-md border border-line bg-raised/30 px-3 py-2 text-xs text-muted'
              : 'rounded-md border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-muted'
          }
        >
          <p className="break-words">
            {"Your account's access to the nginx and SSL folders: "}
            <span
              className={
                operator.ok ? 'font-medium text-ok' : 'font-medium text-bad'
              }
            >
              {operator.ok ? 'ok' : `failed — ${operatorReason}`}
            </span>
          </p>
          {!operator.ok && operator.fix && (
            <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
              <span className="font-medium">Fix:</span> {operator.fix}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted">
        <span>
          PM2 apps at boot: <span className="font-medium text-ink">{pm2BootLabel(service.pm2Boot)}</span>
        </span>
        <span>
          Automatic renewal:{' '}
          <span
            className={
              failing.length > 0
                ? 'font-medium tabular-nums text-bad'
                : 'font-medium tabular-nums text-ink'
            }
          >
            {failing.length} failing
          </span>
        </span>
        {service.pm2.via === 'helper' && (
          <span className="inline-flex items-center gap-1.5">
            <span className="font-medium text-ink">PM2</span>
            runs through the operator helper (helper-driven PM2).
          </span>
        )}
      </div>

      {failing.length > 0 && (
        <ul className="space-y-1">
          {failing.slice(0, 5).map((entry) => (
            <li key={entry.domain} className="text-2xs text-muted">
              <span className="font-mono text-ink">{entry.domain}</span> —{' '}
              {entry.lastError || 'no error recorded'} ({entry.failures}{' '}
              {entry.failures === 1 ? 'failure' : 'failures'})
            </li>
          ))}
        </ul>
      )}

      <RebootReadiness warnings={service.rebootWarnings} />

      <OperatorHelperPanel helper={service.operatorHelper} />

      <NginxOwnerPanel
        initial={service.nginxOwner ?? null}
        onChanged={reloadService}
      />

      <ServerFeaturesPanel />
    </div>
  );
}
