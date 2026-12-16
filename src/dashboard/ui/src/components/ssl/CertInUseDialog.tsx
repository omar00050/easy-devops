import { useEffect, useState } from 'react';
import { api, ApiError } from '../../lib/api';
import type {
  CertConfigReference,
  Certificate,
  CertificateDeleteResult,
} from '../../lib/types';
import { cn } from '../../lib/cn';
import { Button } from '../ui/Button';
import { Checkbox, Select } from '../ui/Field';
import { Collapsible } from '../ui/Collapsible';
import { ElevationCallout, elevationFrom } from '../ui/ElevationCallout';
import { Modal } from '../ui/Modal';
import { InlineAlert } from '../ui/States';

export interface CertInUseState {
  domain: string;
  directory: string | null;
  domains: string[];
  references: CertConfigReference[];
  hint: string | null;
}

type InUseChoice = 'renew' | 'replace' | 'remove-https';

/** The exact three choices offered when a certificate is still in use. */
const IN_USE_CHOICES: ReadonlyArray<{
  id: InUseChoice;
  label: string;
  description: string;
}> = [
  {
    id: 'renew',
    label: 'Renew it instead',
    description: 'Renews this certificate and keeps the domains pointing at it.',
  },
  {
    id: 'replace',
    label: 'Replace with another certificate',
    description:
      'Points every referencing domain at the replacement certificate, then deletes this one.',
  },
  {
    id: 'remove-https',
    label: 'Delete and remove HTTPS from these domains',
    description:
      'Disables SSL on each domain (they will answer over HTTP), then deletes this certificate.',
  },
];

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const payload = error.payload;
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    if (typeof payload.error === 'string' && payload.error) return payload.error;
    if (typeof payload.detail === 'string' && payload.detail) return payload.detail;
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

function errorTitle(error: unknown): string {
  const code = error instanceof ApiError ? (error.code ?? error.payload.code) : null;
  if (code === 'hand_edited') return 'This nginx config was edited by hand';
  if (code === 'replacement_mismatch') return 'The replacement certificate was not accepted';
  return 'Could not delete the certificate';
}

/**
 * Shown on 409 `cert_in_use`. Lists the domains still using the certificate
 * and offers exactly three choices: renew it, replace it, or remove HTTPS from
 * those domains. `hand_edited` and `replacement_mismatch` keep the dialog open
 * and show the server's own message.
 */
export function CertInUseDialog({
  state,
  certificates,
  onClose,
  onRenew,
  onDeleted,
}: {
  state: CertInUseState | null;
  certificates: Certificate[];
  onClose: () => void;
  onRenew: (domain: string) => void;
  onDeleted: (result: CertificateDeleteResult) => void;
}) {
  const [choice, setChoice] = useState<InUseChoice>('renew');
  const [replacement, setReplacement] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [referencesOpen, setReferencesOpen] = useState(false);

  useEffect(() => {
    setChoice('renew');
    setReplacement('');
    setConfirmRemove(false);
    setBusy(false);
    setError(null);
    setReferencesOpen(false);
  }, [state]);

  const others = state
    ? certificates.filter((cert) => cert.domain !== state.domain)
    : [];

  const submit = async () => {
    if (!state || busy) return;
    if (choice === 'renew') {
      onRenew(state.domain);
      return;
    }
    if (choice === 'replace' && !replacement) return;
    if (choice === 'remove-https' && !confirmRemove) return;

    setBusy(true);
    setError(null);
    try {
      const result =
        choice === 'replace'
          ? await api.ssl.remove(state.domain, { inUse: 'replace', replacement })
          : await api.ssl.remove(state.domain, { inUse: 'remove-https' });
      setBusy(false);
      onDeleted(result);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const elevation = elevationFrom(error);
  const actionLabel =
    choice === 'renew'
      ? 'Renew it instead'
      : choice === 'replace'
        ? 'Replace and delete'
        : 'Delete and remove HTTPS';

  return (
    <Modal
      open={state !== null}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={state ? `${state.domain} is still in use` : 'Certificate is still in use'}
      description="Nothing was deleted. At least one nginx configuration still points at this certificate."
      size="lg"
      preventClose={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy} data-autofocus>
            Cancel
          </Button>
          <Button
            variant={choice === 'remove-https' ? 'danger' : 'primary'}
            loading={busy}
            disabled={
              busy ||
              (choice === 'replace' && !replacement) ||
              (choice === 'remove-https' && !confirmRemove)
            }
            onClick={() => void submit()}
          >
            {actionLabel}
          </Button>
        </>
      }
    >
      {state && (
        <div className="space-y-4">
          <div>
            <div className="text-2xs font-medium uppercase tracking-wider text-faint">
              Domains using this certificate
            </div>
            {state.domains.length > 0 ? (
              <ul className="mt-1.5 space-y-1">
                {state.domains.map((domain) => (
                  <li
                    key={domain}
                    className="rounded-md border border-line bg-raised/30 px-2.5 py-1.5 font-mono text-xs text-ink"
                  >
                    {domain}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1.5 text-xs text-muted">
                No stored domain names it, but an nginx configuration still references it.
              </p>
            )}
            {state.directory && (
              <p className="mt-2 break-all font-mono text-2xs text-faint">{state.directory}</p>
            )}
            {state.hint && <p className="mt-1.5 text-2xs text-muted">{state.hint}</p>}
          </div>

          {state.references.length > 0 && (
            <Collapsible
              id="cert-in-use-references"
              className="rounded-md border border-line bg-raised/30"
              headerClassName="px-3 py-2.5"
              contentClassName="border-t border-line px-3 py-2.5"
              title="Config references"
              headerExtra={<span className="text-2xs tabular-nums text-faint">{state.references.length}</span>}
              open={referencesOpen}
              onOpenChange={setReferencesOpen}
            >
              <ul className="space-y-2">
                {state.references.map((reference) => (
                  <li key={`${reference.file}:${reference.line}`}>
                    <div className="break-all font-mono text-2xs font-medium text-ink">
                      {reference.file}:{reference.line}
                    </div>
                    <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-2xs text-muted">
                      {reference.text}
                    </pre>
                  </li>
                ))}
              </ul>
            </Collapsible>
          )}

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-muted">What should happen instead?</legend>
            {IN_USE_CHOICES.map((entry) => (
              <div
                key={entry.id}
                className={cn(
                  'rounded-md border transition-colors duration-[var(--ez-motion-fast)]',
                  choice === entry.id ? 'border-accent/60 bg-accent-soft' : 'border-line'
                )}
              >
                <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2.5">
                  <input
                    type="radio"
                    name="cert-in-use-choice"
                    value={entry.id}
                    checked={choice === entry.id}
                    onChange={() => {
                      setChoice(entry.id);
                      setError(null);
                    }}
                    disabled={busy}
                    className="mt-0.5 size-4 accent-[var(--ez-accent)]"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm text-ink">{entry.label}</span>
                    <span className="mt-0.5 block text-xs text-muted">{entry.description}</span>
                  </span>
                </label>

                {entry.id === 'replace' && choice === 'replace' && (
                  <div className="border-t border-line px-3 py-2.5">
                    {others.length > 0 ? (
                      <Select
                        label="Replacement certificate"
                        value={replacement}
                        onChange={(event) => setReplacement(event.target.value)}
                        disabled={busy}
                        hint="It must cover every affected domain name; the server checks before changing anything."
                      >
                        <option value="">Choose a certificate…</option>
                        {others.map((cert) => (
                          <option key={cert.domain} value={cert.domain}>
                            {cert.domain}
                            {cert.status !== 'valid' ? ` (${cert.status})` : ''}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <p className="text-xs text-muted">
                        No other certificate exists on this server to replace it with.
                      </p>
                    )}
                  </div>
                )}

                {entry.id === 'remove-https' && choice === 'remove-https' && (
                  <div className="border-t border-line px-3 py-2.5">
                    <Checkbox
                      checked={confirmRemove}
                      onChange={(checked) => {
                        setConfirmRemove(checked);
                        setError(null);
                      }}
                      disabled={busy}
                      label="Remove HTTPS from these domains and delete the certificate"
                      hint="Each domain is regenerated without SSL and nginx is tested and reloaded; on any failure everything is restored and the certificate is kept."
                    />
                  </div>
                )}
              </div>
            ))}
          </fieldset>

          {error != null &&
            (elevation ? (
              <ElevationCallout info={elevation} />
            ) : (
              <InlineAlert tone="danger" title={errorTitle(error)}>
                <p className="break-words">{errorMessage(error, 'The certificate was not deleted.')}</p>
                {error instanceof ApiError &&
                  typeof error.payload.fix === 'string' &&
                  error.payload.fix && (
                    <p className="mt-1 break-words text-2xs text-warn">{error.payload.fix}</p>
                  )}
              </InlineAlert>
            ))}
        </div>
      )}
    </Modal>
  );
}
