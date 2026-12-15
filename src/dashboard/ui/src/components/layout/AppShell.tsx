import { useCallback, useEffect, useRef, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { ServiceBanner } from './ServiceBanner';
import { VersionDriftBanner } from './VersionDriftBanner';
import { BlockedBanner } from './BlockedBanner';
import { ErrorBoundary } from '../ErrorBoundary';
import { findNavItem } from '../../lib/navigation';
import { currentYear } from '../../lib/format';

/** Stop retrying a reload's scroll restore after this long. */
const SCROLL_RESTORE_MAX_MS = 3000;

function scrollStorageKey(pathname: string): string {
  return `ez-scroll:${pathname}`;
}

function readStoredScroll(pathname: string): number {
  try {
    const raw = window.sessionStorage.getItem(scrollStorageKey(pathname));
    const value = raw === null ? 0 : Number(raw);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function writeStoredScroll(pathname: string, top: number): void {
  try {
    window.sessionStorage.setItem(
      scrollStorageKey(pathname),
      String(Math.max(0, Math.round(top)))
    );
  } catch {
    /* sessionStorage can be unavailable (private mode, quota). */
  }
}

function isReloadNavigation(): boolean {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return false;
  }
  const entry = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined;
  return entry?.type === 'reload';
}

/**
 * Put the page back where the browser reload found it, retrying while the
 * page's own content grows (a reload renders the shell before the fetch
 * returns). Any wheel, touch, key or pointer input hands control back to the
 * operator, and the retry stops after three seconds either way.
 */
function restoreScrollPosition(container: HTMLElement, top: number): () => void {
  let stopped = false;
  let observer: ResizeObserver | null = null;
  let deadline = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(deadline);
    observer?.disconnect();
    observer = null;
    container.removeEventListener('wheel', stop);
    container.removeEventListener('touchstart', stop);
    container.removeEventListener('keydown', stop);
    container.removeEventListener('pointerdown', stop);
  };

  const apply = () => {
    if (stopped) return;
    container.scrollTop = top;
    if (Math.abs(container.scrollTop - top) <= 1) stop();
  };

  container.addEventListener('wheel', stop, { passive: true });
  container.addEventListener('touchstart', stop, { passive: true });
  container.addEventListener('keydown', stop);
  container.addEventListener('pointerdown', stop);

  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(apply);
    observer.observe(container.firstElementChild ?? container);
  }

  deadline = window.setTimeout(stop, SCROLL_RESTORE_MAX_MS);
  apply();
  return stop;
}

export function AppShell() {
  const [navOpen, setNavOpen] = useState(false);
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  const cancelRestoreRef = useRef<(() => void) | null>(null);
  const lastPathRef = useRef<string | null>(null);
  const [initialPath] = useState(pathname);
  const [initialScroll] = useState(() =>
    isReloadNavigation() ? readStoredScroll(pathname) : 0
  );

  const closeNav = useCallback(() => setNavOpen(false), []);

  // A new page starts at the top; a browser reload of the same page restores
  // the position it had. A data refresh of the same page never remounts, so
  // its scroll stays where it is.
  useEffect(() => {
    setNavOpen(false);
    const main = mainRef.current;
    if (!main) return;

    cancelRestoreRef.current?.();
    cancelRestoreRef.current = null;

    const previous = lastPathRef.current;
    lastPathRef.current = pathname;
    // `previous === pathname` is the StrictMode re-run of this effect on the
    // first mount: restore again instead of jumping to the top.
    const isInitialRun = previous === null || previous === pathname;

    if (isInitialRun && pathname === initialPath && initialScroll > 0) {
      cancelRestoreRef.current = restoreScrollPosition(main, initialScroll);
    } else if (!isInitialRun) {
      main.scrollTo({ top: 0 });
    }
    main.focus({ preventScroll: true });
  }, [pathname, initialPath, initialScroll]);

  // Remember the position while the page scrolls, at most once per frame.
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    let frame = 0;
    const save = () => {
      frame = 0;
      writeStoredScroll(pathname, main.scrollTop);
    };
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(save);
    };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      main.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [pathname]);

  useEffect(() => () => cancelRestoreRef.current?.(), []);

  useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)');
    const onChange = () => {
      if (query.matches) setNavOpen(false);
    };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const item = findNavItem(pathname);

  return (
    <div className="flex h-full min-h-0 bg-canvas">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[80] focus:rounded-md focus:border focus:border-line focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:text-ink focus:shadow-pop"
      >
        Skip to content
      </a>

      <Sidebar open={navOpen} onClose={closeNav} />

      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar onMenu={() => setNavOpen(true)} />
        <main
          ref={mainRef}
          id="main-content"
          tabIndex={-1}
          className="min-h-0 flex-1 overflow-y-auto outline-none"
        >
          <div className="relative isolate mx-auto w-full max-w-[var(--ez-content-max)] px-3 py-4 sm:px-5 sm:py-5 lg:px-7 lg:py-6">
            <div className="dashboard-ambient -z-10" aria-hidden="true" />
            <ServiceBanner />
            <VersionDriftBanner />
            <BlockedBanner />
            <div key={pathname}>
              <ErrorBoundary area={item?.title}>
                <Outlet />
              </ErrorBoundary>
            </div>
          </div>
        </main>
        <footer className="shrink-0 border-t border-line bg-canvas px-3 py-1.5 text-center text-[10px] text-faint sm:px-5">
          © {currentYear()} Easy DevOps · provided by{' '}
          <a
            href="https://devxor.team"
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted underline-offset-2 transition-colors hover:text-ink hover:underline"
          >
            DevXor Team
          </a>
        </footer>
      </div>
    </div>
  );
}
