import { useEffect, useRef, type ReactNode } from 'react';
import { useContentTransition } from '../../hooks/useContentTransition';

export interface ContentTransitionProps {
  /** Identifies what is on screen: route body, app id, domain, config file, run, tab. */
  transitionKey: string | number;
  /** True only when the data belongs to `transitionKey`. */
  ready: boolean;
  /** The loading skeleton: mirror the final layout so nothing jumps. */
  skeleton?: ReactNode;
  className?: string;
  children?: ReactNode;
}

/**
 * The shared page/data transition. Wrap the body, never the page header: the
 * header renders at once, the body goes through the phases documented in
 * `lib/contentTransition.js`.
 *
 * - A key change dims and hides the previous content at once; the new content
 *   fades in only when it is ready, so the old page or item is never shown as
 *   the new one.
 * - The skeleton waits `--ez-skeleton-delay` (300 ms), so a fast load never
 *   flashes it.
 * - The same key with live data (polling, a socket push) updates in place: no
 *   fade, no skeleton.
 *
 * The previous and the current content share ONE slot, so React keeps the
 * same component instances across the switch: the old subtree is never
 * remounted (a remount would re-run its effects and fetch the old item again).
 */
export function ContentTransition({
  transitionKey,
  ready,
  skeleton,
  className,
  children,
}: ContentTransitionProps) {
  const t = useContentTransition(transitionKey, ready);

  // The last content that was actually on screen for the current key, so a
  // key change can render it dimmed (leaving) or as a hidden reserve (pending).
  const lastContent = useRef<ReactNode>(null);
  const live = t.showContent && t.key === transitionKey;
  useEffect(() => {
    if (live) lastContent.current = children;
  }, [live, children]);

  const slot = t.showContent ? children : t.showOld ? lastContent.current : null;
  const slotClass = t.showContent
    ? t.contentClass
    : t.showOld
      ? t.phase === 'leaving'
        ? 'ez-content-leaving'
        : 'ez-content-reserve'
      : '';
  const slotHidden = !t.showContent && t.showOld;

  return (
    <div className={className} aria-busy={t.busy || undefined}>
      {t.showSkeleton && (
        <div inert aria-hidden="true" className={t.skeletonVisible ? 'ez-skeleton-enter' : 'ez-content-reserve'}>
          {skeleton}
        </div>
      )}
      <div
        className={slotClass || undefined}
        inert={slotHidden || undefined}
        aria-hidden={slotHidden || undefined}
        hidden={slot == null ? true : undefined}
      >
        {slot}
      </div>
    </div>
  );
}
