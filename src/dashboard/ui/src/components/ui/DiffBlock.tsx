import { cn } from '../../lib/cn';

/**
 * A read-only unified diff in monospace. Used before saving an nginx config and
 * before applying the ACME challenge-location fix; it never edits anything.
 */
export function DiffBlock({
  diff,
  label = 'Unified diff',
  emptyText = 'No changes.',
  className,
}: {
  diff: string;
  label?: string;
  emptyText?: string;
  className?: string;
}) {
  const lines = diff ? diff.split(/\r?\n/) : [];
  if (lines.length === 0) {
    return <p className={cn('text-xs text-muted', className)}>{emptyText}</p>;
  }
  return (
    <pre
      aria-label={label}
      tabIndex={0}
      className={cn(
        'max-h-80 overflow-auto rounded-md border border-line bg-canvas p-3 font-mono text-2xs leading-relaxed text-muted',
        className
      )}
    >
      {lines.map((line, index) => (
        <div
          key={index}
          className={cn(
            'whitespace-pre',
            line.startsWith('+++') || line.startsWith('---')
              ? 'font-semibold text-ink'
              : line.startsWith('+')
                ? 'text-ok'
                : line.startsWith('-')
                  ? 'text-bad'
                  : line.startsWith('@@')
                    ? 'text-info'
                    : undefined
          )}
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}
