import { X } from 'lucide-react';
import { ApiError } from '../../lib/errors';
import { CopyButton } from './CopyButton';
import { Button } from './Button';
import { InlineAlert } from './States';

export interface ElevationInfo {
  title?: string;
  message: string | null;
  command: string;
  shell: string | null;
  fix: string | null;
}

/**
 * Reads the shared `403 elevation_required` shape from an API failure. The
 * dashboard never elevates and never asks for a password: the answer names the
 * command and shell the operator runs in their own terminal.
 */
export function elevationFrom(error: unknown): ElevationInfo | null {
  if (!(error instanceof ApiError) || error.status !== 403) return null;
  const payload = error.payload;
  const elevated = payload.error === 'elevation_required' || payload.code === 'elevation_required';
  if (!elevated) return null;
  return {
    message: typeof payload.message === 'string' ? payload.message : null,
    command:
      typeof payload.command === 'string' && payload.command
        ? payload.command
        : 'ezz --dash',
    shell: typeof payload.shell === 'string' ? payload.shell : null,
    fix: typeof payload.fix === 'string' ? payload.fix : null,
  };
}

/**
 * The one elevation notice for nginx and SSL actions (the same markup the
 * service lifecycle card has used since 1.4.9). Reuse it instead of a toast so
 * the exact command and fix stay on screen.
 */
export function ElevationCallout({
  info,
  onDismiss,
  className,
}: {
  info: ElevationInfo;
  onDismiss?: () => void;
  className?: string;
}) {
  const title =
    info.title ??
    (info.shell
      ? `Run the command in ${info.shell}`
      : 'Additional permissions are needed');
  return (
    <InlineAlert
      tone="warning"
      title={title}
      className={className}
      action={
        onDismiss ? (
          <Button variant="ghost" size="sm" onClick={onDismiss} aria-label="Dismiss">
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        ) : undefined
      }
    >
      {info.message && <p>{info.message}</p>}
      <div className="mt-2 rounded-md border border-line bg-canvas p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <code className="break-all font-mono text-xs text-ink">{info.command}</code>
          <CopyButton value={info.command} label="Copy command" withText />
        </div>
        {info.shell && (
          <p className="mt-1.5 text-2xs text-faint">Run it in {info.shell}.</p>
        )}
      </div>
      {info.fix && (
        <p className="mt-2 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
          <span className="font-medium">Fix:</span> {info.fix}
        </p>
      )}
      <p className="mt-2 text-2xs text-faint">
        The dashboard cannot elevate itself or ask for a password. Run the command in a terminal
        you control.
      </p>
    </InlineAlert>
  );
}
