import { AlertTriangle, CheckCircle2, Info, TriangleAlert } from 'lucide-react';
import type { RebootWarning } from '../../lib/types';
import { Badge } from '../ui/Badge';

const SEVERITY_STYLES = {
  danger: 'border-bad/30 bg-bad-soft',
  warning: 'border-warn/30 bg-warn-soft',
  info: 'border-info/25 bg-info-soft',
} as const;

const SEVERITY_TEXT = {
  danger: 'text-bad',
  warning: 'text-warn',
  info: 'text-info',
} as const;

const SEVERITY_LABEL = {
  danger: 'Danger',
  warning: 'Warning',
  info: 'Info',
} as const;

const SEVERITY_ICON = {
  danger: AlertTriangle,
  warning: TriangleAlert,
  info: Info,
} as const;

/**
 * 1.4.18: what will not come back after a reboot without anyone signing in.
 * Shown inside Settings → Service (ServiceOperatorStatus). Returns null only
 * when an older backend sent no `rebootWarnings` field at all; an empty array
 * is the positive "nothing found" answer.
 */
export function RebootReadiness({
  warnings,
}: {
  warnings?: RebootWarning[] | null;
}) {
  if (warnings === undefined || warnings === null) return null;
  const list = Array.isArray(warnings) ? warnings : [];
  const dangerCount = list.filter((warning) => warning.severity === 'danger').length;
  const warningCount = list.filter((warning) => warning.severity === 'warning').length;

  return (
    <div className="rounded-md border border-line bg-raised/20 px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-ink">After a reboot without sign-in</span>
        {list.length === 0 ? (
          <span className="inline-flex items-center gap-1 text-ok">
            <CheckCircle2 className="size-3.5" aria-hidden="true" />
            <span className="font-medium">Check passed</span>
          </span>
        ) : (
          <>
            {dangerCount > 0 && <Badge tone="bad">{dangerCount} danger</Badge>}
            {warningCount > 0 && <Badge tone="warn">{warningCount} warning</Badge>}
            {dangerCount === 0 && warningCount === 0 && (
              <Badge tone="info">{list.length} info</Badge>
            )}
          </>
        )}
      </div>

      {list.length === 0 ? (
        <p className="mt-1 text-muted">
          Reboot check: nothing found that would stay down after a reboot.
        </p>
      ) : (
        <ul className="mt-2 space-y-2">
          {list.map((warning, index) => {
            const severity = warning.severity in SEVERITY_STYLES
              ? warning.severity
              : 'warning';
            const Icon = SEVERITY_ICON[severity];
            return (
              <li
                key={`${warning.code}-${index}`}
                className={`rounded-md border px-2.5 py-2 ${SEVERITY_STYLES[severity]}`}
              >
                <div className="flex items-start gap-2">
                  <Icon
                    className={`mt-0.5 size-3.5 shrink-0 ${SEVERITY_TEXT[severity]}`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`text-2xs font-medium uppercase tracking-wide ${SEVERITY_TEXT[severity]}`}>
                        {SEVERITY_LABEL[severity]}
                      </span>
                      <span className="font-mono text-2xs text-faint">{warning.code}</span>
                    </div>
                    <p className="mt-0.5 break-words text-ink">{warning.message}</p>
                    {warning.fix && (
                      <p className="mt-1 break-words text-muted">
                        <span className="font-medium text-ink">Fix:</span> {warning.fix}
                      </p>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
