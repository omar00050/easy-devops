import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  CheckCircle2,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useRealtime } from '../app/RealtimeProvider';
import { useService } from '../app/ServiceProvider';
import { useSslProgress } from '../hooks/useSslProgress';
import {
  SSL_ISSUANCE_STAGES,
  challengeFixDomain,
  failingRenewalsFromCerts,
  hasChallengeFixInPreflight,
  newSslOpId,
  preflightFrom,
  servedCertificateDiffers,
  servedMismatchText,
  sslFailureFrom,
} from '../lib/sslProgress';
import type {
  Certificate,
  CertificateDeleteResult,
  CertStatus,
  Domain,
  FailingRenewalsResponse,
  IssuanceSuccess,
  RenewAllResult,
  RenewResult,
  RenewSkippedResult,
} from '../lib/types';
import { formatDate, formatDaysLeft, pluralize } from '../lib/format';
import { cn } from '../lib/cn';
import {
  useConfirm,
  useDocumentTitle,
  useRefreshOnVisible,
  useResource,
} from '../hooks/useResource';
import { useLocalChange } from '../hooks/useLocalChange';
import { PageHeader } from '../components/layout/PageHeader';
import { Card } from '../components/ui/Card';
import { Collapsible } from '../components/ui/Collapsible';
import { ContentTransition } from '../components/ui/ContentTransition';
import { Badge, StatusDot, type Tone } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../components/ui/ElevationCallout';
import {
  EmptyState,
  ErrorState,
  InlineAlert,
  PageSkeleton,
  Skeleton,
} from '../components/ui/States';
import { useToast } from '../components/ui/Toast';
import {
  IssuanceFailurePanel,
  IssuanceSuccessPanel,
  formatDurationMs,
} from '../components/ssl/IssuancePanels';
import { CertInUseDialog, type CertInUseState } from '../components/ssl/CertInUseDialog';
import { ChallengeFixDialog } from '../components/ssl/ChallengeFixDialog';
import { FailingRenewalsBanner } from '../components/ssl/FailingRenewalsBanner';
import { IssueCertificateModal } from '../components/ssl/IssueCertificateModal';
import { PreflightResult } from '../components/ssl/PreflightResult';
import { StageList } from '../components/ssl/StageList';
import { StopNginxDialog, type StopNginxRequest } from '../components/ssl/StopNginxDialog';
import { UnmanagedCertsSection } from '../components/ssl/UnmanagedCertsSection';
import { ConfigMismatchDialog } from '../components/domains/ConfigMismatchDialog';
import { PendingApplyBanner } from '../components/nginx/PendingApplyBanner';

const CONFIG_MISMATCH_TEXT = "The nginx file does not match this domain's settings";

const CERT_STATUS: Record<CertStatus, { label: string; tone: Tone }> = {
  valid: { label: 'Valid', tone: 'ok' },
  expiring: { label: 'Expiring', tone: 'warn' },
  expired: { label: 'Expired', tone: 'bad' },
  not_issued: { label: 'Not issued yet', tone: 'neutral' },
  unreadable: { label: 'Unreadable', tone: 'bad' },
  // A backend older than contract 2.16.0 reported "unreadable" as "error".
  error: { label: 'Unreadable', tone: 'bad' },
};

function isUnreadable(status: CertStatus): boolean {
  return status === 'unreadable' || status === 'error';
}

function daysTone(days: number | null): string {
  if (days === null) return 'text-faint';
  if (days < 0) return 'text-bad';
  if (days < 30) return 'text-warn';
  return 'text-ink';
}

function renewalSummary(result: {
  summary?: string;
  fellBack?: boolean;
  nginxDownMs?: number;
  staging?: boolean;
}): string {
  const parts: string[] = [];
  if (result.summary) parts.push(result.summary);
  if (result.fellBack) {
    parts.push(`nginx was stopped for ${formatDurationMs(result.nginxDownMs)} while the challenge ran.`);
  }
  if (result.staging) parts.push('This is a staging certificate that browsers will not trust.');
  return parts.join(' ') || 'The certificate was renewed.';
}

function renewFailureValue(entry: RenewAllResult): unknown {
  if (entry.error && typeof entry.error === 'object') return entry.error;
  if (typeof entry.error === 'string') {
    return { step: entry.error, cause: entry.detail };
  }
  return entry.detail ?? 'No certificate was issued.';
}

/** The socket fallback every live stage list shares. */
function BusyLine({ children }: { children: ReactNode }) {
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-md border border-line bg-raised/40 px-3 py-2.5 text-xs text-muted"
    >
      <Loader2 className="spin mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="break-words">{children}</span>
    </p>
  );
}

interface RenewRun {
  domain: string;
  done: boolean;
  result?: IssuanceSuccess;
  /** D.8: renewing an unused certificate is a neutral info note, not a failure. */
  skipped?: string;
  error?: unknown;
}

function isRenewSkipped(result: RenewResult): result is RenewSkippedResult {
  return 'skipped' in result && result.skipped === 'unused';
}

interface RenewAllRun {
  domains: string[];
  done: boolean;
  results: RenewAllResult[] | null;
  error?: unknown;
}

type StopRetry = { kind: 'renew'; cert: Certificate } | { kind: 'renew-all' };

interface PendingStop extends StopNginxRequest {
  retry: StopRetry;
}

export function SslPage() {
  useDocumentTitle('SSL certificates');
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { connected } = useRealtime();
  const { service, reload: reloadService } = useService();
  const resource = useResource<Certificate[]>((signal) => api.ssl.list(signal));
  const failingResource = useResource<FailingRenewalsResponse>((signal) =>
    api.ssl.failingRenewals(signal)
  );
  const [params, setParams] = useSearchParams();

  // One id for the page's own renew/renew-all operations. It is created before
  // the subscription below, and `ssl:progress` is never replayed, so the
  // listener is already attached when a request starts.
  const [opId] = useState(() => newSslOpId());
  const progress = useSslProgress(opId);

  const issueOpen = params.get('new') === '1' || Boolean(params.get('domain'));
  const prefillDomain = params.get('domain') ?? '';
  const domains = useResource<Domain[]>((signal) => api.domains.list(signal), [], {
    enabled: issueOpen,
  });

  const [renewing, setRenewing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [renewRun, setRenewRun] = useState<RenewRun | null>(null);
  const [renewAllRun, setRenewAllRun] = useState<RenewAllRun | null>(null);
  const [collapsedRows, setCollapsedRows] = useState<Record<string, boolean>>({});
  const [certInUse, setCertInUse] = useState<CertInUseState | null>(null);
  const [stopRequest, setStopRequest] = useState<PendingStop | null>(null);
  const [stopBusy, setStopBusy] = useState(false);
  const [fixDomain, setFixDomain] = useState<string | null>(null);
  const [mismatchDomain, setMismatchDomain] = useState<string | null>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [unmanagedToken, setUnmanagedToken] = useState(0);
  const renewAllCarried = useRef<RenewAllResult[]>([]);

  const reloadAll = () => {
    resource.reload();
    failingResource.reload();
    setUnmanagedToken((value) => value + 1);
  };

  useRefreshOnVisible(reloadAll);
  useLocalChange(['ssl', 'domains'], reloadAll);

  const certs = resource.data;
  const failingRenewals =
    failingResource.data?.failingRenewals ??
    (failingResource.error ? failingRenewalsFromCerts(certs ?? []) : []);
  const counts = useMemo(() => {
    const list = certs ?? [];
    return {
      total: list.length,
      valid: list.filter((cert) => cert.status === 'valid').length,
      expiring: list.filter(
        (cert) => cert.status === 'expiring' || (cert.daysLeft !== null && cert.daysLeft >= 0 && cert.daysLeft < 30)
      ).length,
      expired: list.filter(
        (cert) => cert.status === 'expired' || (cert.daysLeft !== null && cert.daysLeft < 0)
      ).length,
      unreadable: list.filter((cert) => isUnreadable(cert.status)).length,
      notIssued: list.filter((cert) => cert.status === 'not_issued').length,
    };
  }, [certs]);

  const renewable = useMemo(
    () => (certs ?? []).filter((cert) => cert.daysLeft !== null && cert.daysLeft < 30),
    [certs]
  );

  const attention = counts.expiring > 0 || counts.expired > 0 || counts.unreadable > 0;

  const closeIssue = () => setParams({}, { replace: true });
  const openIssue = () => setParams({ new: '1' });
  const openIssueFor = (domain: string) => setParams({ domain });

  const stagesFor = (domain: string) => progress.byDomain[domain] ?? {};
  const heardFor = (domain: string) =>
    connected && Object.keys(progress.byDomain[domain] ?? {}).length > 0;

  const renewOne = async (cert: Certificate, allowStop = false) => {
    if (renewing || removing) return;
    setElevation(null);
    progress.clear(cert.domain);
    setRenewing(cert.domain);
    setRenewRun({ domain: cert.domain, done: false });
    try {
      const result = await api.ssl.renew(cert.domain, opId, allowStop === true ? true : undefined);
      if (isRenewSkipped(result)) {
        const message =
          result.message || 'not used: SSL is off for this domain (or no file uses it)';
        setRenewRun({ domain: cert.domain, done: true, skipped: message });
        toast.info('Not used — nothing to renew', message);
        reloadAll();
        return;
      }
      setRenewRun({ domain: cert.domain, done: true, result });
      const reloadFailed =
        result.code === 'reload_failed' ||
        result.pendingApply?.reason === 'reload_failed' ||
        (typeof result.error === 'string' && result.error.length > 0);
      const stopped = result.pendingApply?.reason === 'nginx_stopped';
      if (reloadFailed) {
        toast.error(
          `${cert.domain} renewed, but nginx did not reload`,
          result.error || 'Saved, but not applied yet — use Reload nginx once the error is fixed.'
        );
      } else if (stopped) {
        toast.info('Saved; nginx is not running, it will use this when it starts');
      } else if (result.applied === false || result.nginxReloaded === false) {
        toast.warning(
          `${cert.domain} renewed, but nginx has not taken it yet`,
          'Use Reload nginx once nginx is reachable.'
        );
      } else {
        toast.success(`${cert.domain} renewed`, renewalSummary(result));
      }
      reloadAll();
    } catch (error) {
      if (
        !allowStop &&
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'needs_stop_confirmation'
      ) {
        setRenewRun(null);
        setStopRequest({
          reason:
            typeof error.payload.reason === 'string' && error.payload.reason
              ? error.payload.reason
              : error.message,
          fix: typeof error.payload.fix === 'string' ? error.payload.fix : null,
          retry: { kind: 'renew', cert },
        });
        return;
      }
      setRenewRun({ domain: cert.domain, done: true, error });
    } finally {
      setRenewing(null);
    }
  };

  const removeOne = async (cert: Certificate) => {
    if (renewing || removing) return;
    const ok = await confirm({
      title: `Delete the certificate for ${cert.domain}?`,
      body: 'Its files are removed from disk and this cannot be undone. The deletion is refused if any nginx configuration still references the certificate.',
      confirmLabel: 'Delete certificate',
      tone: 'danger',
    });
    if (!ok) return;

    setElevation(null);
    setRemoving(cert.domain);
    try {
      const result = await api.ssl.remove(cert.domain);
      toast.success(`${cert.domain} deleted`, `Removed ${result.directory}.`);
      reloadAll();
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
      } else if (error instanceof ApiError && error.code === 'cert_in_use') {
        const payload = error.payload;
        const domains = Array.isArray(payload.domains)
          ? payload.domains.filter((value): value is string => typeof value === 'string')
          : Array.isArray(payload.usedBy)
            ? payload.usedBy.filter((value): value is string => typeof value === 'string')
            : [];
        setCertInUse({
          domain: cert.domain,
          directory: typeof payload.directory === 'string' ? payload.directory : null,
          domains,
          references: Array.isArray(payload.references) ? payload.references : [],
          hint: typeof payload.hint === 'string' ? payload.hint : null,
        });
      } else {
        const detail =
          error instanceof ApiError && typeof error.payload.detail === 'string'
            ? error.payload.detail
            : error instanceof Error
              ? error.message
              : undefined;
        toast.error(`Could not delete ${cert.domain}`, detail);
      }
    } finally {
      setRemoving(null);
    }
  };

  const handleInUseDeleted = (result: CertificateDeleteResult) => {
    const action = result.action;
    setCertInUse(null);
    toast.success(
      `${result.deleted} deleted`,
      action === 'remove-https'
        ? `HTTPS was removed from ${pluralize(result.changedDomains?.length ?? 0, 'domain')}.`
        : action === 'replace'
          ? `${pluralize(result.changedDomains?.length ?? 0, 'domain')} now use the replacement certificate.`
          : `Removed ${result.directory}.`
    );
    reloadAll();
  };

  const renewInUse = (domain: string) => {
    setCertInUse(null);
    const cert = (certs ?? []).find((entry) => entry.domain === domain);
    if (cert) void renewOne(cert);
    else toast.error('Certificate not found in the list', 'Refresh the list and try again.');
  };

  const mergeRenewAllResults = (
    previous: RenewAllResult[],
    latest: RenewAllResult[]
  ): RenewAllResult[] => {
    const merged = new Map<string, RenewAllResult>();
    for (const entry of previous) merged.set(entry.domain, entry);
    for (const entry of latest) merged.set(entry.domain, entry);
    return Array.from(merged.values());
  };

  const renewAll = async (allowStop = false, priorResults: RenewAllResult[] = []) => {
    if (renewing || removing || renewable.length === 0) return;
    if (!allowStop) {
      const ok = await confirm({
        title: `Renew ${pluralize(renewable.length, 'certificate')}?`,
        body: 'Every certificate expiring within 30 days is renewed one at a time. nginx keeps running unless a challenge has to fall back to standalone mode, which stops it briefly.',
        confirmLabel: 'Renew now',
        tone: 'accent',
      });
      if (!ok) return;
      renewAllCarried.current = [];
    }

    const carried = allowStop ? priorResults : [];
    const targets = Array.from(
      new Set([
        ...renewable.map((cert) => cert.domain),
        ...carried.map((entry) => entry.domain),
      ])
    );
    setElevation(null);
    progress.clear();
    setCollapsedRows({});
    setRenewing('all');
    setRenewAllRun({ domains: targets, done: false, results: carried.length > 0 ? carried : null });
    try {
      const results = await api.ssl.renewAll(opId, allowStop === true ? true : undefined);
      const merged = mergeRenewAllResults(carried, results);
      const runDomains =
        merged.length > 0 ? merged.map((entry) => entry.domain) : targets;
      setRenewAllRun({ domains: runDomains, done: true, results: merged });
      renewAllCarried.current = merged;
      const failed = merged.filter((entry) => !entry.success).length;
      const unused = merged.filter(
        (entry) => entry.skipped === 'unused' || entry.notUsed === true
      ).length;
      const renewed = merged.filter(
        (entry) => entry.success && entry.skipped !== 'unused' && entry.notUsed !== true
      ).length;
      if (merged.length === 0) {
        toast.info('Nothing to renew', 'No certificate expires within 30 days.');
      } else if (failed === 0) {
        if (renewed === 0 && unused > 0) {
          toast.info(
            'Nothing was renewed',
            `${pluralize(unused, 'certificate')} not used: SSL is off for this domain (or no file uses it).`
          );
        } else if (unused > 0) {
          toast.success(
            `${pluralize(renewed, 'certificate')} renewed`,
            `${unused} not used and left unchanged.`
          );
        } else {
          toast.success(
            `${pluralize(renewed, 'certificate')} renewed`,
            'The new certificates are already on disk.'
          );
        }
      } else {
        toast.warning(
          'Some certificates were not renewed',
          `${renewed} renewed, ${failed} failed.`
        );
      }
      reloadAll();
      reloadService();
    } catch (error) {
      if (
        !allowStop &&
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'needs_stop_confirmation'
      ) {
        const payloadResults = Array.isArray(error.payload.results)
          ? (error.payload.results as unknown[]).filter(
              (entry): entry is RenewAllResult =>
                Boolean(
                  entry &&
                    typeof entry === 'object' &&
                    typeof (entry as RenewAllResult).domain === 'string'
                )
            )
          : [];
        const partial = mergeRenewAllResults(carried, payloadResults);
        renewAllCarried.current = partial;
        // Keep what already ran on screen and refresh the list, so Cancel
        // still shows the partial results instead of discarding them.
        setRenewAllRun(
          partial.length > 0
            ? {
                domains: partial.map((entry) => entry.domain),
                done: true,
                results: partial,
              }
            : null
        );
        reloadAll();
        setStopRequest({
          reason:
            typeof error.payload.reason === 'string' && error.payload.reason
              ? error.payload.reason
              : error.message,
          fix: typeof error.payload.fix === 'string' ? error.payload.fix : null,
          note: 'The API cannot select only the remaining domains: confirming retries every certificate still expiring within 30 days. Certificates already renewed are skipped.',
          retry: { kind: 'renew-all' },
        });
        return;
      }
      setRenewAllRun({
        domains: targets,
        done: true,
        results: carried.length > 0 ? carried : null,
        error,
      });
    } finally {
      setRenewing(null);
    }
  };

  const confirmStop = async () => {
    if (!stopRequest || stopBusy) return;
    const request = stopRequest;
    setStopBusy(true);
    try {
      if (request.retry.kind === 'renew') {
        // Only this confirm handler retries with allowStop: true.
        await renewOne(request.retry.cert, true);
      } else {
        await renewAll(true, renewAllCarried.current);
      }
    } finally {
      setStopBusy(false);
      setStopRequest(null);
    }
  };

  const renewRunFailure = renewRun?.error ? sslFailureFrom(renewRun.error) : null;
  const renewRunPreflight = renewRun?.error
    ? preflightFrom(renewRun.error)
    : renewRun?.result
      ? preflightFrom(renewRun.result)
      : null;
  const renewRunElevation = renewRun?.error ? elevationFrom(renewRun.error) : null;
  const renewRunFixDomain = renewRun?.error
    ? challengeFixDomain(renewRun.error, renewRun.domain)
    : null;
  const renewRunPreflightHasFix = hasChallengeFixInPreflight(renewRunPreflight);
  const renewAllElevation = renewAllRun?.error != null ? elevationFrom(renewAllRun.error) : null;
  const renewEmailRequired =
    renewRun?.error instanceof ApiError && renewRun.error.code === 'email_required';

  const renewAllDomains = renewAllRun
    ? Array.from(
        new Set([
          ...renewAllRun.domains,
          ...(renewAllRun.results ?? []).map((entry) => entry.domain),
        ])
      )
    : [];

  return (
    <>
      <PageHeader
        title="SSL certificates"
        description="Let’s Encrypt certificates managed by this installation. Renewals keep nginx running where possible."
        meta={
          certs ? (
            <span className="text-2xs tabular-nums text-faint">
              {pluralize(counts.total, 'certificate')} · {counts.valid} valid
              {counts.notIssued > 0 ? ` · ${counts.notIssued} not issued` : ''}
            </span>
          ) : undefined
        }
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              loading={resource.loading || failingResource.loading}
              icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
              onClick={reloadAll}
            >
              Refresh
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={renewable.length === 0 || renewing !== null || removing !== null}
              loading={renewing === 'all'}
              onClick={() => void renewAll()}
            >
              Renew expiring
              {renewable.length > 0 ? ` (${renewable.length})` : ''}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Plus className="size-3.5" aria-hidden="true" />}
              onClick={openIssue}
            >
              New certificate
            </Button>
          </>
        }
      />

      <ContentTransition
        transitionKey="page"
        ready={certs != null || resource.error != null}
        skeleton={
          <PageSkeleton>
            <Card className="overflow-hidden">
              {[0, 1, 2, 3].map((key) => (
                <div
                  key={key}
                  className="flex items-center gap-3 border-b border-line/60 px-4 py-3 last:border-0 sm:gap-4"
                >
                  <Skeleton className="size-2.5 shrink-0 rounded-full" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-3.5 w-40 max-w-[60%] rounded" />
                    <Skeleton className="h-3 w-56 max-w-[75%] rounded" />
                  </div>
                  <Skeleton className="h-5 w-16 rounded-pill" />
                  <Skeleton className="h-7 w-16 rounded-md" />
                </div>
              ))}
            </Card>
          </PageSkeleton>
        }
      >
        {!certs ? (
          <ErrorState error={resource.error} onRetry={reloadAll} />
        ) : (
          <>
            {elevation && (
              <ElevationCallout
                info={elevation}
                onDismiss={() => setElevation(null)}
                className="mb-4"
              />
            )}
            <PendingApplyBanner
              pending={service?.pendingNginxApply ?? null}
              onReloaded={() => {
                reloadAll();
                reloadService();
              }}
              className="mb-4"
            />
            <FailingRenewalsBanner
              items={failingRenewals}
              certs={certs}
              className="mb-4"
            />
            {attention && (
              <InlineAlert
                tone={counts.expired > 0 || counts.unreadable > 0 ? 'danger' : 'warning'}
                title="Certificates need attention"
                className="mb-4"
              >
                {[
                  counts.expired > 0 ? `${counts.expired} expired` : null,
                  counts.expiring > 0 ? `${counts.expiring} expiring within 30 days` : null,
                  counts.unreadable > 0 ? `${counts.unreadable} unreadable` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                . Renewing uses the same domain; an unreadable certificate is replaced by a freshly
                issued one.
              </InlineAlert>
            )}
            {certs.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<ShieldCheck className="size-5" aria-hidden="true" />}
                  title="No certificates yet"
                  description="Issue a Let’s Encrypt certificate for a domain, then point the domain’s SSL settings at its files."
                  action={
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Plus className="size-3.5" aria-hidden="true" />}
                      onClick={openIssue}
                    >
                      Issue a certificate
                    </Button>
                  }
                />
              </Card>
            ) : (
              <div className="space-y-3">
                {resource.error && (
                  <div className="rounded-md border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-xs text-muted">
                    Showing the last known list. {resource.error.message}{' '}
                    <button
                      type="button"
                      className="font-medium text-ink underline-offset-2 hover:underline"
                      onClick={reloadAll}
                    >
                      Try again
                    </button>
                  </div>
                )}

                <Card className="overflow-hidden">
                  <ul className="divide-y divide-line">
                    {certs.map((cert) => {
                      const status = CERT_STATUS[cert.status] ?? {
                        label: cert.status,
                        tone: 'neutral' as Tone,
                      };
                      const busyHere = renewing === cert.domain;
                      const unreadable = isUnreadable(cert.status);
                      const notIssued = cert.status === 'not_issued';
                      const servedDiffers = servedCertificateDiffers(cert);
                      const servedWarning =
                        servedDiffers || cert.served?.fingerprintMatches === false;
                      const servedReason = servedMismatchText(cert.served);
                      return (
                        <li
                          key={cert.domain}
                          className="flex flex-col gap-2.5 px-4 py-3 transition-colors duration-[var(--ez-motion-fast)] hover:bg-raised/40 sm:flex-row sm:items-center sm:gap-4"
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-3">
                            <StatusDot
                              tone={status.tone}
                              pulse={cert.status === 'valid'}
                              className="mt-1.5"
                            />
                            <div className="min-w-0">
                              <div className="truncate font-mono text-sm font-semibold text-ink">
                                {cert.domain}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted">
                                {unreadable ? (
                                  <span>Certificate files are unreadable</span>
                                ) : notIssued ? (
                                  <span>No certificate has been issued for this domain yet</span>
                                ) : (
                                  <>
                                    <span>Expires {formatDate(cert.expiry)}</span>
                                    {servedWarning && (
                                      <>
                                        <span className="text-faint" aria-hidden="true">
                                          ·
                                        </span>
                                        {cert.served?.notAfter && (
                                          <span
                                            className={cn(
                                              servedWarning && 'font-medium text-warn'
                                            )}
                                            title={
                                              servedWarning
                                                ? 'nginx is serving a different certificate than the file on disk.'
                                                : 'nginx is serving this certificate.'
                                            }
                                          >
                                            Served certificate expires on{' '}
                                            {formatDate(cert.served.notAfter)}
                                          </span>
                                        )}
                                        <Badge tone="warn">
                                          Different from the certificate on disk
                                        </Badge>
                                        {servedReason && (
                                          <span className="break-words font-medium text-warn">
                                            {servedReason}
                                          </span>
                                        )}
                                      </>
                                    )}
                                    <span className="text-faint" aria-hidden="true">
                                      ·
                                    </span>
                                    <span
                                      className={cn('font-mono font-medium', daysTone(cert.daysLeft))}
                                    >
                                      {cert.daysLeft !== null
                                        ? cert.daysLeft < 0
                                          ? `${Math.abs(cert.daysLeft)}d overdue`
                                          : `${cert.daysLeft}d`
                                        : formatDaysLeft(cert.daysLeft)}
                                    </span>
                                    {cert.autoRenew && cert.autoRenew !== 'off' && (
                                      <>
                                        <span className="text-faint" aria-hidden="true">
                                          ·
                                        </span>
                                        <span
                                          title={
                                            cert.autoRenew === 'auto'
                                              ? 'The background service renews this certificate on its own.'
                                              : cert.autoRenew === 'manual'
                                                ? 'DNS-validated (wildcard) certificates need a TXT record added by hand, so they are not renewed automatically.'
                                                : 'No enabled domain serves this certificate, so it is not renewed automatically.'
                                          }
                                          className={cert.autoRenew === 'manual' ? 'text-warn' : undefined}
                                        >
                                          {cert.autoRenew === 'auto'
                                            ? `Auto-renews ${cert.autoRenewDays ?? 7}d before expiry`
                                            : cert.autoRenew === 'manual'
                                              ? 'Manual renewal (DNS)'
                                              : 'Not in use'}
                                        </span>
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                              {cert.configStatus?.matchesSettings === false && (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-warn">
                                  <span role="status">{CONFIG_MISMATCH_TEXT}</span>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setMismatchDomain(cert.domain)}
                                  >
                                    Rewrite from settings
                                  </Button>
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 pl-7 sm:w-28 sm:shrink-0 sm:pl-0">
                            <Badge tone={status.tone} dot>
                              {status.label}
                            </Badge>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 pl-7 sm:pl-0">
                            {notIssued ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={renewing !== null || removing !== null}
                                onClick={() => openIssueFor(cert.domain)}
                              >
                                Issue
                              </Button>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                loading={busyHere}
                                disabled={renewing !== null || removing !== null}
                                onClick={() => renewOne(cert)}
                              >
                                Renew
                              </Button>
                            )}
                            {unreadable && (
                              <Button
                                variant="dangerGhost"
                                size="sm"
                                icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                                loading={removing === cert.domain}
                                disabled={renewing !== null || removing !== null}
                                onClick={() => removeOne(cert)}
                              >
                                Delete
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              </div>
            )}
            <UnmanagedCertsSection
              refreshToken={unmanagedToken}
              onChanged={() => {
                reloadAll();
                reloadService();
              }}
              className="mt-5"
            />
          </>
        )}
      </ContentTransition>

      {issueOpen && (
        <IssueCertificateModal
          key={prefillDomain || 'new'}
          domains={domains.data ?? []}
          initialDomain={prefillDomain}
          onClose={closeIssue}
          onIssued={reloadAll}
        />
      )}

      <Modal
        open={renewRun !== null}
        onClose={() => setRenewRun(null)}
        title={
          renewRun
            ? renewRun.done && renewRun.error
              ? `${renewRun.domain} was not renewed`
              : renewRun.done && renewRun.skipped
                ? `${renewRun.domain}: not used`
                : renewRun.done
                  ? `${renewRun.domain} renewed`
                  : `Renewing ${renewRun.domain}`
            : 'Renewing'
        }
        description={
          renewRun?.done && renewRun.error
            ? 'The certificate already on disk was not replaced.'
            : undefined
        }
        size="md"
        preventClose={Boolean(renewRun && !renewRun.done)}
        footer={
          <>
            {renewEmailRequired && (
              <Button
                variant="secondary"
                onClick={() => {
                  setRenewRun(null);
                  navigate('/settings');
                }}
              >
                Open settings
              </Button>
            )}
            <Button
              variant="primary"
              disabled={Boolean(renewRun && !renewRun.done)}
              onClick={() => setRenewRun(null)}
            >
              Close
            </Button>
          </>
        }
      >
        {renewRun && (
          <div className="space-y-3">
            {heardFor(renewRun.domain) ? (
              <StageList
                stages={SSL_ISSUANCE_STAGES}
                states={stagesFor(renewRun.domain)}
                ariaLabel={`Renewal stages for ${renewRun.domain}`}
                failure={renewRunFailure}
                timedOut={renewRunFailure?.stage === 'timeout'}
              />
            ) : renewRun.done ? null : (
              <BusyLine>
                Renewing <span className="font-mono text-ink">{renewRun.domain}</span>. The live
                stage list needs the dashboard’s connection; the result appears here when it
                finishes.
              </BusyLine>
            )}

            {renewRunPreflight && (
              <PreflightResult preflight={renewRunPreflight} onFixChallenge={setFixDomain} />
            )}

            {renewRunElevation && <ElevationCallout info={renewRunElevation} />}

            {renewRun.done && renewRun.skipped && (
              <InlineAlert tone="info" title="Not used">
                <p className="break-words">{renewRun.skipped}</p>
              </InlineAlert>
            )}

            {renewRun.done && !renewRun.skipped &&
              (renewRun.error ? (
                !renewRunElevation &&
                !heardFor(renewRun.domain) && (
                  <IssuanceFailurePanel
                    value={renewRun.error}
                    title="The certificate could not be renewed"
                  />
                )
              ) : (
                renewRun.result && (
                  <IssuanceSuccessPanel result={renewRun.result} title="Certificate renewed" />
                )
              ))}

            {renewRunFixDomain && !renewRunPreflightHasFix && (
              <div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setFixDomain(renewRunFixDomain)}
                >
                  Fix it
                </Button>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={renewAllRun !== null}
        onClose={() => setRenewAllRun(null)}
        title={renewAllRun?.done ? 'Renewal results' : 'Renewing expiring certificates'}
        description={
          renewAllRun
            ? renewAllRun.results
              ? `${
                  renewAllRun.results.filter(
                    (entry) =>
                      entry.success && entry.skipped !== 'unused' && entry.notUsed !== true
                  ).length
                } of ${renewAllRun.results.length} certificates renewed.`
              : `${pluralize(renewAllRun.domains.length, 'certificate')} queued, one at a time.`
            : undefined
        }
        size="lg"
        preventClose={Boolean(renewAllRun && !renewAllRun.done)}
        footer={
          <Button
            variant="secondary"
            disabled={Boolean(renewAllRun && !renewAllRun.done)}
            onClick={() => setRenewAllRun(null)}
          >
            Close
          </Button>
        }
      >
        {renewAllRun && renewAllRun.done && renewAllRun.results?.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck className="size-5" aria-hidden="true" />}
            title="Nothing to renew"
            description="No certificate expires within 30 days."
          />
        ) : (
          <ul className="space-y-2.5">
            {renewAllDomains.map((domain) => {
              const entry = renewAllRun?.results?.find((item) => item.domain === domain) ?? null;
              const isUnused = entry?.skipped === 'unused' || entry?.notUsed === true;
              const domainStages = stagesFor(domain);
              const heard = heardFor(domain);
              const running = connected && Object.values(domainStages).some((state) => state.status === 'running');
              const busy = Boolean(renewAllRun && !renewAllRun.done && !entry && !running);
              const failure = entry && !entry.success ? sslFailureFrom(entry) : null;
              const preflight = entry ? preflightFrom(entry) : null;
              const entryFixDomain =
                entry && !entry.success ? challengeFixDomain(entry, entry.domain) : null;
              const entryPreflightHasFix = hasChallengeFixInPreflight(preflight);
              const expanded = !collapsedRows[domain];
              const summary = entry
                ? entry.success
                  ? isUnused
                    ? entry.message ??
                      'not used: SSL is off for this domain (or no file uses it)'
                    : renewalSummary(entry)
                  : failure?.message ?? 'Not renewed'
                : running
                  ? 'Renewing…'
                  : busy
                    ? 'Waiting for its turn'
                    : 'Not started';

              return (
                <li key={domain}>
                  <Collapsible
                    id={`renew-${domain}`}
                    className="rounded-md border border-line bg-raised/30"
                    headerClassName="px-3.5 py-3"
                    contentClassName="px-3.5 pb-3"
                    open={expanded}
                    onOpenChange={(next) =>
                      setCollapsedRows((current) => ({ ...current, [domain]: !next }))
                    }
                    icon={
                      <span className="shrink-0">
                        {entry ? (
                          entry.success ? (
                            isUnused ? (
                              <Info className="size-4 text-info" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 className="size-4 text-ok" aria-hidden="true" />
                            )
                          ) : (
                            <XCircle className="size-4 text-bad" aria-hidden="true" />
                          )
                        ) : running ? (
                          <Loader2 className="spin size-4 text-accent-text" aria-hidden="true" />
                        ) : (
                          <StatusDot tone="neutral" />
                        )}
                      </span>
                    }
                    title={
                      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="truncate font-mono text-sm font-medium text-ink">
                          {domain}
                        </span>
                        {entry && (
                          <Badge tone={entry.success ? (isUnused ? 'info' : 'ok') : 'bad'}>
                            {entry.success ? (isUnused ? 'Not used' : 'Renewed') : 'Failed'}
                          </Badge>
                        )}
                      </span>
                    }
                    description={summary}
                  >
                    <div className="mt-2.5 border-t border-line pt-2.5">
                      {heard ? (
                        <StageList
                          stages={SSL_ISSUANCE_STAGES}
                          states={domainStages}
                          ariaLabel={`Renewal stages for ${domain}`}
                          failure={failure}
                          timedOut={failure?.stage === 'timeout'}
                        />
                      ) : entry ? (
                        entry.success ? (
                          <p className="text-xs text-muted">
                            {isUnused
                              ? entry.message ??
                                'not used: SSL is off for this domain (or no file uses it)'
                              : renewalSummary(entry)}
                          </p>
                        ) : null
                      ) : renewAllRun && !renewAllRun.done ? (
                        <BusyLine>
                          Renewing <span className="font-mono text-ink">{domain}</span>. The live
                          stage list needs the dashboard’s connection.
                        </BusyLine>
                      ) : null}

                      {preflight && (
                        <PreflightResult
                          preflight={preflight}
                          className="mt-2.5"
                          onFixChallenge={setFixDomain}
                        />
                      )}

                      {entry && !entry.success && !heard && (
                        <div className="mt-2.5">
                          <IssuanceFailurePanel
                            value={renewFailureValue(entry)}
                            title={`${entry.domain} was not renewed`}
                          />
                        </div>
                      )}

                      {entryFixDomain && !entryPreflightHasFix && (
                        <div className="mt-2">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setFixDomain(entryFixDomain)}
                          >
                            Fix it
                          </Button>
                        </div>
                      )}

                      {entry && entry.success && entry.pendingApply?.reason === 'reload_failed' && (
                        <div className="mt-2.5">
                          <InlineAlert tone="danger" title="Saved, but nginx did not reload">
                            <p>
                              Saved changes are not applied yet; use Reload nginx once the
                              problem is fixed.
                            </p>
                          </InlineAlert>
                        </div>
                      )}
                      {entry && entry.success && entry.pendingApply?.reason === 'nginx_stopped' && (
                        <div className="mt-2.5">
                          <InlineAlert
                            tone="info"
                            title="Saved; nginx is not running, it will use this when it starts"
                          >
                            <p>The certificate is on disk and nginx picks it up when it starts.</p>
                          </InlineAlert>
                        </div>
                      )}
                      {entry?.success && entry.configRegenerated && (
                        <p className="mt-2 text-2xs text-faint">
                          The nginx config was regenerated so it can answer the ACME challenge.
                        </p>
                      )}
                    </div>
                  </Collapsible>
                </li>
              );
            })}
          </ul>
        )}
        {renewAllRun?.error != null && (
          <div className="mt-3">
            {renewAllElevation ? (
              <ElevationCallout info={renewAllElevation} />
            ) : (
              <IssuanceFailurePanel value={renewAllRun.error} title="The renewal run failed" />
            )}
          </div>
        )}
      </Modal>

      <CertInUseDialog
        state={certInUse}
        certificates={certs ?? []}
        onClose={() => setCertInUse(null)}
        onRenew={renewInUse}
        onDeleted={handleInUseDeleted}
      />

      <StopNginxDialog
        request={stopRequest}
        busy={stopBusy}
        onCancel={() => {
          if (!stopBusy) setStopRequest(null);
        }}
        onConfirm={() => void confirmStop()}
      />

      <ChallengeFixDialog
        domain={fixDomain}
        onClose={() => setFixDomain(null)}
        onApplied={reloadAll}
      />

      <ConfigMismatchDialog
        domain={mismatchDomain}
        onClose={() => setMismatchDomain(null)}
        onRewritten={() => {
          reloadAll();
          reloadService();
        }}
      />
    </>
  );
}
