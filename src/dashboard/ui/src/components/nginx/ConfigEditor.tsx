import { useEffect, useMemo, useRef, useState } from 'react';
import { Save, Undo2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { NginxConfigPreview } from '../../lib/types';
import { cn } from '../../lib/cn';
import { useConfirm, useResource } from '../../hooks/useResource';
import { useToast } from '../ui/Toast';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { ContentTransition } from '../ui/ContentTransition';
import { DiffBlock } from '../ui/DiffBlock';
import { Select } from '../ui/Field';
import { ElevationCallout, elevationFrom, type ElevationInfo } from '../ui/ElevationCallout';
import { Modal } from '../ui/Modal';
import { ErrorState, InlineAlert, Skeleton } from '../ui/States';
import { ConfigBackups } from './ConfigBackups';

interface ReviewedChange extends NginxConfigPreview {
  filename: string;
  content: string;
}

function nginxErrorOutput(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const payload = error.payload;
    if (typeof payload.output === 'string' && payload.output) return payload.output;
    if (typeof payload.error === 'string' && payload.error) return payload.error;
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    if (typeof payload.detail === 'string' && payload.detail) return payload.detail;
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

/** The documented `400 { success: false, output }` rejected-test answer. */
function isRejectedConfigError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status === 400 &&
    error.payload.success === false &&
    typeof error.payload.output === 'string'
  );
}

/**
 * Nginx → Advanced: the raw configuration editor behind a warning, with a
 * mandatory diff preview before saving, the backup list, and rollback on a
 * failed `nginx -t`. Saving posts the content; `NginxConfigError` shows the
 * server output and the previous file is restored by the server.
 */
export function ConfigEditor({
  refreshToken = 0,
  onDraftChange,
}: {
  refreshToken?: number;
  /** Reports the unsaved raw-edit state so the page can guard a tab switch. */
  onDraftChange?: (dirty: boolean, filename: string | null) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const configsResource = useResource<string[]>(
    (signal) => api.nginx.configs(signal),
    [refreshToken]
  );

  const [selected, setSelected] = useState<string | null>(null);
  const [loadedFile, setLoadedFile] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [configError, setConfigError] = useState<unknown>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [review, setReview] = useState<ReviewedChange | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [elevation, setElevation] = useState<ElevationInfo | null>(null);
  const [configResult, setConfigResult] = useState<{
    ok: boolean;
    outcomeUnknown?: boolean;
    /** Unknown outcome only: whether the file could be reloaded from the server. */
    reloadedFromServer?: boolean;
    output: string;
    backupId?: string | null;
    reloaded?: boolean;
  } | null>(null);
  const [backupsToken, setBackupsToken] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const dirty = selected !== null && content !== original;

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    onDraftChange?.(dirty, selected);
  }, [dirty, selected, onDraftChange]);

  async function selectConfig(filename: string) {
    if (!filename || filename === selected || loadingFile || saving) return;
    if (dirty) {
      const ok = await confirm({
        title: 'Discard unsaved changes?',
        body: `${selected} has edits that were not saved.`,
        confirmLabel: 'Discard',
        cancelLabel: 'Keep editing',
        tone: 'danger',
      });
      if (!ok) return;
    }
    setSelected(filename);
    setLoadingFile(true);
    setConfigError(null);
    setConfigResult(null);
    setPreviewError(null);
    setSaveError(null);
    setElevation(null);
    try {
      const result = await api.nginx.getConfig(filename);
      setContent(result.content);
      setOriginal(result.content);
    } catch (error) {
      setConfigError(error);
      setContent('');
      setOriginal('');
    } finally {
      // The result (text or error) belongs to this filename from now on.
      setLoadedFile(filename);
      setLoadingFile(false);
    }
  }

  useEffect(() => {
    if (selected || !configsResource.data?.length) return;
    void selectConfig(configsResource.data[0]);
    // selectConfig reads the current selection and edit state at call time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configsResource.data, selected]);

  const reviewChanges = async () => {
    if (!selected || previewing || saving || loadingFile || !dirty) return;
    setPreviewing(true);
    setPreviewError(null);
    setSaveError(null);
    setElevation(null);
    try {
      const preview = await api.nginx.previewConfig(selected, content);
      setReview({ filename: selected, content, ...preview });
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) setElevation(refused);
      else setPreviewError(error);
    } finally {
      setPreviewing(false);
    }
  };

  const saveReviewed = async () => {
    const currentReview = review;
    if (!currentReview || saving) return;
    setSaving(true);
    setSaveError(null);
    setElevation(null);
    try {
      const result = await api.nginx.saveConfig(currentReview.filename, currentReview.content);
      setOriginal(currentReview.content);
      setConfigResult({
        ok: true,
        output: result.output || 'Saved and tested successfully.',
        backupId: result.backupId ?? null,
        reloaded: result.reloaded === true,
      });
      setReview(null);
      toast.success(
        'Configuration saved',
        result.reloaded === true
          ? 'nginx -t passed and nginx reloaded.'
          : 'nginx -t passed. Reload nginx to apply it.'
      );
      setBackupsToken((value) => value + 1);
    } catch (error) {
      const refused = elevationFrom(error);
      if (refused) {
        setElevation(refused);
        setSaveError(error);
      } else if (isRejectedConfigError(error)) {
        // Only the documented rejected-test answer proves nginx rejected the
        // file and the server restored the previous bytes.
        setSaveError(error);
        setConfigResult({
          ok: false,
          output: nginxErrorOutput(error, 'The save failed.'),
        });
      } else {
        // A network failure, 5xx or anything else: the write may or may not
        // have landed. Close the review, reload the file from the server and
        // show the error without claiming the file was restored.
        setSaveError(null);
        setReview(null);
        setConfigResult({
          ok: false,
          outcomeUnknown: true,
          output: nginxErrorOutput(error, 'The save outcome is unknown.'),
        });
        try {
          const latest = await api.nginx.getConfig(currentReview.filename);
          setContent(latest.content);
          setOriginal(latest.content);
          setConfigResult((prev) => (prev ? { ...prev, reloadedFromServer: true } : prev));
          toast.error(
            'Save outcome unknown',
            'The file was reloaded from the server. Check whether your change was saved.'
          );
        } catch (reloadError) {
          setConfigError(reloadError);
          toast.error(
            'Save outcome unknown',
            'The file could not be reloaded either. Reload the page, then check whether your change was saved.'
          );
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const revertConfig = () => {
    setContent(original);
    setConfigResult(null);
    setPreviewError(null);
  };

  const reloadAfterRestore = async (filename: string) => {
    if (filename !== selected) return;
    try {
      const result = await api.nginx.getConfig(filename);
      setContent(result.content);
      setOriginal(result.content);
      setConfigResult(null);
    } catch (error) {
      setConfigError(error);
    }
  };

  const lineNumbers = useMemo(() => {
    const count = content.split('\n').length;
    return Array.from({ length: Math.max(count, 1) }, (_, index) => index + 1);
  }, [content]);

  const configListSettled =
    configsResource.data !== null || configsResource.error !== null;
  const configReady =
    configListSettled && (selected === null || loadedFile === selected);
  const configElevation = elevationFrom(configError);

  return (
    <div className="space-y-5">
      <InlineAlert tone="warning" title="Advanced: raw nginx configuration">Edits here are written to nginx directly. Each save is backed up and tested with nginx -t; a failing save is rolled back.</InlineAlert>

      {elevation && (
        <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">Configuration files</h2>
              {dirty && <Badge tone="warn">Unsaved changes</Badge>}
            </div>
            <p className="mt-0.5 text-xs text-muted">
              Review the unified diff before saving. Every save is written, tested with nginx
              -t, and rolled back if nginx rejects it.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Configuration file"
              value={selected ?? ''}
              disabled={saving || loadingFile || !configsResource.data?.length}
              onChange={(event) => void selectConfig(event.target.value)}
              className="w-full sm:w-60"
            >
              <option value="" disabled>
                Select a config file…
              </option>
              {(configsResource.data ?? []).map((filename) => (
                <option key={filename} value={filename}>
                  {filename}
                </option>
              ))}
            </Select>
            <Button
              variant="ghost"
              size="sm"
              disabled={!dirty || saving || previewing}
              icon={<Undo2 className="size-3.5" aria-hidden="true" />}
              onClick={revertConfig}
            >
              Revert
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!selected || !dirty || saving || loadingFile}
              loading={previewing}
              icon={<Save className="size-3.5" aria-hidden="true" />}
              onClick={() => void reviewChanges()}
            >
              Review changes
            </Button>
          </div>
        </div>

        {previewError != null && (
          <div className="border-b border-line px-4 py-3 sm:px-5">
            <InlineAlert tone="danger" title="Could not preview the changes">
              <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-2xs">
                {nginxErrorOutput(previewError, 'The preview failed.')}
              </pre>
            </InlineAlert>
          </div>
        )}

        <ContentTransition
          transitionKey={selected ?? 'none'}
          ready={configReady}
          skeleton={
            <div className="p-4 sm:p-5">
              <Skeleton className="h-[480px]" />
            </div>
          }
        >
          {configsResource.error && !configsResource.data ? (
            <div className="p-4 sm:p-5">
              <ErrorState error={configsResource.error} onRetry={configsResource.reload} />
            </div>
          ) : !configsResource.data ? null : configsResource.data.length === 0 ? (
            <div className="px-4 py-14 text-center text-sm text-muted sm:px-5">
              No configuration files were found.
            </div>
          ) : configError ? (
            <div className="p-4 sm:p-5">
              {configElevation ? (
                <ElevationCallout info={configElevation} />
              ) : (
                <ErrorState
                  error={configError}
                  title="Could not load this configuration"
                  onRetry={() => (selected ? void selectConfig(selected) : undefined)}
                />
              )}
            </div>
          ) : !selected ? (
            <div className="px-4 py-14 text-center text-sm text-muted sm:px-5">
              Select a configuration file to start editing.
            </div>
          ) : (
            <div className="relative flex h-[min(56vh,520px)] min-h-[280px] overflow-hidden bg-canvas">
              <div
                ref={gutterRef}
                aria-hidden="true"
                className="config-editor pointer-events-none w-12 shrink-0 overflow-hidden border-r border-line bg-inset/40 py-3 pr-2 text-right text-faint"
              >
                {lineNumbers.map((line) => (
                  <div key={line}>{line}</div>
                ))}
              </div>
              <textarea
                ref={textareaRef}
                value={content}
                onChange={(event) => setContent(event.target.value)}
                onScroll={() => {
                  if (gutterRef.current && textareaRef.current) {
                    gutterRef.current.scrollTop = textareaRef.current.scrollTop;
                  }
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault();
                    void reviewChanges();
                  }
                }}
                wrap="off"
                spellCheck={false}
                aria-label={selected ? `${selected} contents` : 'nginx configuration'}
                className="config-editor h-full w-full resize-none bg-transparent py-3 pl-4 pr-4 text-ink caret-accent outline-none"
              />
            </div>
          )}
        </ContentTransition>

        {configResult && (
          <div
            className={cn(
              'border-t px-4 py-3 sm:px-5',
              configResult.ok ? 'border-ok/25 bg-ok-soft' : 'border-bad/25 bg-bad-soft'
            )}
          >
            <p
              className={cn(
                'text-xs font-medium',
                configResult.ok ? 'text-ok' : 'text-bad'
              )}
            >
              {configResult.ok
                ? `Saved — nginx test passed${
                    configResult.reloaded ? ' and nginx reloaded' : '; reload nginx to apply it'
                  }`
                : configResult.outcomeUnknown
                  ? configResult.reloadedFromServer
                    ? 'Save outcome unknown — the file was reloaded'
                    : 'Save outcome unknown — reload the page to see the current file'
                  : 'Save rejected — the previous file was restored'}
            </p>
            {configResult.ok && (
              <p className="mt-1 text-2xs text-muted">
                Backup ID:{' '}
                <span className="font-mono text-ink">{configResult.backupId ?? 'none'}</span>
                {' · '}
                {configResult.reloaded ? 'nginx reloaded' : 'nginx not reloaded'}
              </p>
            )}
            {configResult.output && (
              <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs text-muted">
                {configResult.output}
              </pre>
            )}
          </div>
        )}
      </Card>

      <ConfigBackups
        filename={selected}
        reloadToken={backupsToken}
        draftDirty={dirty}
        onRestored={(filename) => void reloadAfterRestore(filename)}
      />

      <Modal
        open={review !== null}
        onClose={() => {
          if (!saving) {
            setReview(null);
            setSaveError(null);
          }
        }}
        title={review ? `Review changes to ${review.filename}` : 'Review changes'}
        description="Nothing has been written yet. Saving backs up the current file, writes the change, runs nginx -t and reloads nginx."
        size="lg"
        preventClose={saving}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={saving}
              data-autofocus
              onClick={() => {
                setReview(null);
                setSaveError(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={saving}
              disabled={!review || review.diff.length === 0}
              onClick={() => void saveReviewed()}
            >
              Save
            </Button>
          </>
        }
      >
        {review && (
          <div className="space-y-3">
            {review.status === 'hand-edited' && (
              <InlineAlert tone="warning" title="This file was edited by hand">
                Saving replaces it with your edited version. The current file is kept in the
                backup list first.
              </InlineAlert>
            )}
            {elevation && (
              <ElevationCallout info={elevation} onDismiss={() => setElevation(null)} />
            )}
            <DiffBlock diff={review.diff} label="Configuration diff" emptyText="No changes." />
            {saveError != null && !elevationFrom(saveError) && (
              <InlineAlert
                tone="danger"
                title={
                  isRejectedConfigError(saveError)
                    ? 'nginx rejected this configuration — the previous file was restored'
                    : 'The save did not complete — the outcome is unknown'
                }
              >
                <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-2xs">
                  {nginxErrorOutput(saveError, 'The save failed.')}
                </pre>
              </InlineAlert>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
