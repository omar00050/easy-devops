/**
 * lib/warnings.ts — normalise the two warning shapes the API mixes:
 * nginx warning strings (`"nginx: [warn] ..."`) and structured warning
 * objects (`{ code, message, fix }`, e.g. `cloudflare_redirect_loop`).
 *
 * Every normalised warning has a non-empty message so a toast or alert is
 * never a blank "Saved with a warning".
 */

export interface NormalizedWarning {
  code?: string;
  message: string;
  fix?: string | null;
}

export function normalizeWarnings(raw: unknown): NormalizedWarning[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedWarning[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (text) out.push({ message: text });
      continue;
    }
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const code =
        typeof record.code === 'string' && record.code.trim()
          ? record.code.trim()
          : undefined;
      const fix =
        typeof record.fix === 'string' && record.fix.trim()
          ? record.fix.trim()
          : null;
      const errorText =
        typeof record.error === 'string' && record.error.trim()
          ? record.error.trim()
          : null;
      const message =
        typeof record.message === 'string' && record.message.trim()
          ? record.message.trim()
          : typeof record.detail === 'string' && record.detail.trim()
            ? record.detail.trim()
            : errorText && errorText !== code
              ? errorText
              : null;
      if (!message && !fix && !code) continue;
      out.push({
        ...(code ? { code } : {}),
        message: message ?? (fix ? 'Saved with a warning' : code ?? 'Warning'),
        ...(fix ? { fix } : {}),
      });
    }
  }
  return out;
}

export function warningText(warning: NormalizedWarning): string {
  return [warning.message, warning.fix].filter(Boolean).join(' ');
}
