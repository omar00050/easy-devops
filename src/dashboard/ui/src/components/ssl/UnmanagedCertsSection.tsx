import { useState } from 'react';
import { KeyRound, RefreshCw, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { UnmanagedCertificate, UnmanagedCertificatesResponse } from '../../lib/types';
import { formatDate, formatDaysLeft } from '../../lib/format';
import { useConfirm, useResource } from '../../hooks/useResource';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardBody, CardHeader } from '../ui/Card';
import { CopyButton } from '../ui/CopyButton';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { EmptyState, ErrorState, InlineAlert, Skeleton } from '../ui/States';
import { useToast } from '../ui/Toast';

interface TakeOverOutcome {
  tone: 'success' | 'danger' | 'warning' | 'info';
  title: string;
  message: string;
  fix?: string | null;
  unchanged?: boolean;
}

function certDomain(cert: UnmanagedCertificate): string | null {
  const name = cert.names.find((entry) => typeof entry === 'string' && entry.trim());
  if (!name) return null;
  return name.startsWith('*.') ? name.slice(2) : name;
}

/**
 * D.6 (1.4.11): certificates referenced by active nginx configs from outside
 * the SSL directory. Lists expiry and usage, warns about expired/near-expiry
 * certificates (icon + text) and offers the confirmed "Take over with Easy
 * DevOps" action that issues a managed certificate and points the nginx file
 * at it.
 */
export function UnmanagedCertsSection({
  refreshToken = 0,
  onChanged,
  className,
}: {
  refreshToken?: number;
  onChanged?: () => void;
  className?: string;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const resource = useResource<UnmanagedCertificatesResponse>(
    (signal) => api.ssl.unmanaged(signal),
    [refreshToken]
  );
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<TakeOverOutcome | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);

  const list = resource.data?.certificates ?? [];

  const takeOver = async (cert: UnmanagedCertificate) => {
    if (busyFile) return;
    const domain = certDomain(cert);
    if (!domain) {
      setOutcome({
        tone: 'danger',
        title: 'No domain name could be read',
        message: `Read ${cert.certFile} to find a name before taking it over.`,
      });
      return;
    }
    const ok = await confirm({
      title: `Take over ${cert.certFile} with Easy DevOps?`,
      body: (
        <>
          <p>
            Issue a managed certificate for <span className="font-mono text-ink">{domain}</span> and
            point <span className="break-all font-mono text-ink">{cert.certFile}</span> at it?
            Backup, nginx -t, reload, restore on failure.
          </p>
          <p className="mt-1.5 text-2xs text-faint">
            An issuance failure changes nothing.
          </p>
        </>
      ),
      confirmLabel: 'Take over with Easy DevOps',
      cancelLabel: 'Cancel',
      tone: 'accent',
    });
    if (!ok) return;

    setBusyFile(cert.certFile);
    setOutcome(null);
    setElevation(null);
    try {
      const result = await api.ssl.takeOverUnmanaged({
        file: cert.certFile,
        domain,
        confirm: true,
      });
      if (result.ok === true) {
        const reloaded = result.reloaded !== false;
        setOutcome({
          tone: 'success',
          title: reloaded ? 'Certificate taken over — applied' : 'Certificate taken over',
          message: reloaded
            ? `Issued a managed certificate for ${result.domain ?? domain} and updated ${cert.certFile}; nginx reloaded.`
            : `Issued a managed certificate for ${result.domain ?? domain} and updated ${cert.certFile}; nginx was not reloaded.`,
        });
        toast.success('Certificate taken over', `${domain} now uses a managed certificate.`);
        resource.reload();
        onChanged?.();
        return;
      }
      setOutcome({
        tone: 'danger',
        title: 'The take-over did not finish',
        message:
          (typeof result.error === 'string' && result.error) ||
          (typeof result.message === 'string' && result.message) ||
          'The unmanaged certificate could not be taken over.',
        fix: typeof result.fix === 'string' ? result.fix : null,
        unchanged: result.restored === true || typeof result.code === 'string',
      });
      resource.reload();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else if (error instanceof ApiError && error.code === 'needs_confirmation') {
        // We only send confirm after the dialog; if the server still asks,
        // show its confirmation text instead of pretending it ran.
        setOutcome({
          tone: 'warning',
          title: 'Confirmation required',
          message:
            typeof error.payload.message === 'string' && error.payload.message
              ? error.payload.message
              : 'The server asked for confirmation again. Nothing was changed.',
          fix: typeof error.payload.fix === 'string' ? error.payload.fix : null,
          unchanged: true,
        });
      } else if (error instanceof ApiError) {
        const payload = error.payload;
        const unchangedCodes = new Set([
          'issue_failed',
          'missing_file',
          'no_domain',
          'unreadable_file',
          'no_ssl_directive',
        ]);
        setOutcome({
          tone: 'danger',
          title: 'The take-over did not finish',
          message:
            typeof payload.error === 'string' && payload.error
              ? payload.error
              : typeof payload.message === 'string' && payload.message
                ? payload.message
                : typeof payload.detail === 'string' && payload.detail
                  ? payload.detail
                  : error.message,
          fix: typeof payload.fix === 'string' ? payload.fix : null,
          unchanged:
            payload.restored === true ||
            (typeof error.code === 'string' && unchangedCodes.has(error.code)),
        });
      } else {
        setOutcome({
          tone: 'danger',
          title: 'The take-over did not finish',
          message: error instanceof Error ? error.message : 'The take-over failed.',
        });
      }
      resource.reload();
    } finally {
      setBusyFile(null);
    }
  };

  return (
    <Card className={`overflow-hidden${className ? ` ${className}` : ''}`}>
      <CardHeader
        icon={<KeyRound className="size-4" aria-hidden="true" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            Unmanaged certificates
            {resource.data && (
              <Badge tone={list.some((c) => c.expired) ? 'bad' : list.length > 0 ? 'warn' : 'neutral'}>
                {list.length}
              </Badge>
            )}
          </span>
        }
        description="Certificates nginx references outside the dashboard's SSL directory."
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
          <InlineAlert tone={outcome.tone} title={outcome.title}>
            <p className="whitespace-pre-wrap break-words">{outcome.message}</p>
            {outcome.fix && (
              <p className="mt-1 break-words rounded border border-warn/25 bg-warn-soft px-2 py-1 text-2xs text-warn">
                <span className="font-medium">Fix:</span> {outcome.fix}
              </p>
            )}
            {outcome.unchanged && (
              <p className="mt-1.5 text-2xs text-faint">
                Nothing was changed; the nginx file and the certificate on disk are as they were.
              </p>
            )}
          </InlineAlert>
        )}

        {!resource.data && resource.loading ? (
          <div className="space-y-2" aria-busy="true" aria-label="Loading unmanaged certificates">
            <Skeleton className="h-16 rounded-md" />
            <Skeleton className="h-16 rounded-md" />
          </div>
        ) : !resource.data && resource.error ? (
          <ErrorState
            error={resource.error}
            title="Could not read the unmanaged certificates"
            onRetry={resource.reload}
            className="border-0"
          />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck className="size-5" aria-hidden="true" />}
            title="No unmanaged certificates"
            description="Every certificate referenced by nginx is inside the dashboard's SSL directory."
          />
        ) : (
          <ul className="space-y-2.5">
            {list.map((cert) => {
              const domain = certDomain(cert);
              const expired = cert.expired || (cert.daysLeft !== null && cert.daysLeft < 0);
              const near = !expired && (cert.nearExpiry || (cert.daysLeft !== null && cert.daysLeft <= 14));
              const unreadable = Boolean(cert.error);
              return (
                <li
                  key={cert.certFile}
                  className="rounded-md border border-line bg-raised/30 p-3.5"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-all font-mono text-xs font-semibold text-ink">
                          {cert.certFile}
                        </span>
                        {expired && (
                          <Badge tone="bad">
                            <ShieldAlert className="size-3" aria-hidden="true" />
                            Expired
                          </Badge>
                        )}
                        {near && (
                          <Badge tone="warn">
                            <TriangleAlert className="size-3" aria-hidden="true" />
                            Near expiry
                          </Badge>
                        )}
                        {unreadable && (
                          <Badge tone="bad">
                            <ShieldAlert className="size-3" aria-hidden="true" />
                            Unreadable
                          </Badge>
                        )}
                      </div>

                      {cert.names.length > 0 ? (
                        <p className="break-all text-2xs text-muted">
                          Names: <span className="font-mono text-ink">{cert.names.join(', ')}</span>
                        </p>
                      ) : (
                        <p className="text-2xs text-faint">No domain names could be read.</p>
                      )}

                      {cert.keyFile && (
                        <p className="break-all font-mono text-2xs text-faint">
                          Key: {cert.keyFile}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs">
                        {cert.notAfter ? (
                          <span className="text-muted">
                            Expires {formatDate(cert.notAfter)}
                          </span>
                        ) : (
                          <span className="text-faint">Expiry unknown</span>
                        )}
                        {cert.daysLeft !== null && (
                          <span
                            className={
                              expired
                                ? 'font-medium text-bad'
                                : near
                                  ? 'font-medium text-warn'
                                  : 'text-muted'
                            }
                          >
                            {expired
                              ? `Expired ${Math.abs(cert.daysLeft)} day${Math.abs(cert.daysLeft) === 1 ? '' : 's'} ago`
                              : formatDaysLeft(cert.daysLeft)}
                          </span>
                        )}
                      </div>

                      {expired && (
                        <p className="flex items-start gap-1.5 text-2xs text-bad">
                          <ShieldAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                          <span>This certificate has expired; sites using it show a certificate error.</span>
                        </p>
                      )}
                      {near && (
                        <p className="flex items-start gap-1.5 text-2xs text-warn">
                          <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                          <span>This certificate expires within 14 days.</span>
                        </p>
                      )}
                      {cert.error && (
                        <p className="break-words rounded border border-bad/25 bg-bad-soft px-2 py-1 font-mono text-2xs text-bad">
                          {cert.error}
                        </p>
                      )}

                      <div className="text-2xs text-muted">
                        <span className="font-medium text-ink">Used by:</span>{' '}
                        {cert.usedBy.length > 0 ? (
                          <span className="break-all font-mono">{cert.usedBy.join(', ')}</span>
                        ) : (
                          <span className="text-faint">no active nginx file reported</span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <CopyButton value={cert.certFile} label="Copy certificate path" />
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={busyFile === cert.certFile}
                        disabled={busyFile !== null || !domain}
                        onClick={() => void takeOver(cert)}
                      >
                        Take over with Easy DevOps
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}
