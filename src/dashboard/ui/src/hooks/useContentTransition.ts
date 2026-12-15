import { useEffect, useState } from 'react';
import {
  initialState,
  nextDeadline,
  reduce,
  view,
  type ContentTransitionKey,
  type ContentTransitionPhase,
  type ContentTransitionState,
  type ContentTransitionView,
} from '../lib/contentTransition';

/** `performance.now()` in the browser, with a safe fallback. */
function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Whether the operator asked for reduced motion, kept live so switching the OS
 * setting takes effect without a reload.
 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(query.matches);
    setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  return reduced;
}

export interface ContentTransitionResult extends ContentTransitionView {
  phase: ContentTransitionPhase;
  /** The key the state machine is on (equals the argument after the first render). */
  key: ContentTransitionKey;
}

/**
 * Drives the shared content transition for one key.
 *
 * `key` identifies the thing on screen (a route body, an app id, a domain
 * form, a config file, a run, a tab). `ready` must mean "the data belongs to
 * this key": `useResource` keeps the previous key's data while the next one
 * loads, so compare a loaded id or use `!loading && data != null`.
 *
 * One timer follows the state machine's `nextDeadline`; same-key updates
 * (polling, socket pushes, `reloadSilent`) change nothing once `shown`.
 */
export function useContentTransition(
  key: ContentTransitionKey,
  ready: boolean
): ContentTransitionResult {
  const reducedMotion = usePrefersReducedMotion();
  const [state, setState] = useState<ContentTransitionState>(() =>
    initialState({ key, ready, now: nowMs(), reducedMotion })
  );

  // Adjust during render (React's "state from props" pattern), not in an
  // effect: an effect would commit one frame with the new key's children under
  // the old phase, and the component would record them as the old content.
  let current = state;
  if (current.key !== key) {
    current = reduce(current, { type: 'key', key, ready, now: nowMs() }, { reducedMotion });
  } else if (current.ready !== ready) {
    current = reduce(current, { type: 'ready', ready, now: nowMs() }, { reducedMotion });
  }
  if (current !== state) setState(current);

  // A timer can fire a fraction of a millisecond before its deadline; the tick
  // then returns the same state, React bails out and nothing would re-arm the
  // timer (the skeleton of a slow load never appeared). `rearm` forces the
  // effect to run again in that case, and the next timeout is ~0 ms.
  const [rearm, setRearm] = useState(0);
  useEffect(() => {
    const deadline = nextDeadline(state, { reducedMotion });
    if (deadline === null) return;
    const id = window.setTimeout(() => {
      setState((previous) => reduce(previous, { type: 'tick', now: nowMs() }, { reducedMotion }));
      setRearm((value) => value + 1);
    }, Math.max(0, deadline - nowMs()) + 1);
    return () => window.clearTimeout(id);
  }, [state, reducedMotion, rearm]);

  return { phase: current.phase, key: current.key, ...view(current) };
}
