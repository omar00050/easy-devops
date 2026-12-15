/**
 * The shared content transition: a tiny, framework-free state machine for
 * page and data changes.
 *
 * Plain ESM with no imports and no JSX, so the Node e2e suite can import it
 * directly (see e2e/dashboard-ui.test.mjs). Types live beside it in
 * `contentTransition.d.ts`; React consumes it through
 * `hooks/useContentTransition.ts` and `components/ui/ContentTransition.tsx`,
 * and the CSS classes are in `styles/global.css`.
 *
 * Phases:
 *   shown    current content, no animation
 *   leaving  key changed: the previous content is still rendered, dimmed
 *            (`ez-content-leaving`), inert and hidden from assistive tech
 *   pending  nothing visible; the previous content or the skeleton reserves
 *            the space (`ez-content-reserve`, visibility: hidden)
 *   skeleton the skeleton is visible (`ez-skeleton-enter`, fade in)
 *   entering the new content fades in (`ez-content-enter`) -> shown
 *
 * Rules:
 *   - A key change leaves at once; the old content is never presented as the
 *     new one. Ready during `leaving` cuts the fade short -> `entering`; a key
 *     change whose data is already ready goes straight to `entering`.
 *   - `leaving` ends after FADE_MS -> `pending`.
 *   - `pending` -> `skeleton` once SKELETON_DELAY_MS has passed since the key
 *     change (or the mount), so a fast load never flashes a skeleton.
 *   - Ready in `pending`/`skeleton` -> `entering` -> `shown` after FADE_MS.
 *   - The same key never transitions: once `shown`, a ready flip (a silent
 *     reload, a socket push, polling) keeps the content in place.
 *   - Reduced motion skips `leaving` and `entering` (key change -> `pending`,
 *     ready -> `shown`) but keeps the 300 ms skeleton delay, which is not
 *     motion.
 */

/** How long a load may take before the skeleton is shown. */
export const SKELETON_DELAY_MS = 300;

/** How long the fade out and the fade in take (equals --ez-motion-fast). */
export const FADE_MS = 150;

/**
 * @param {{ key: string | number, ready: boolean, now: number, reducedMotion?: boolean }} input
 * @returns {import('./contentTransition').ContentTransitionState}
 */
export function initialState({ key, ready, now, reducedMotion = false }) {
  const phase = ready ? (reducedMotion ? 'shown' : 'entering') : 'pending';
  return { phase, key, ready, loadStart: now, since: now, hasOld: false };
}

/**
 * @param {import('./contentTransition').ContentTransitionState} state
 * @param {import('./contentTransition').ContentTransitionEvent} event
 * @param {{ reducedMotion?: boolean }} [options]
 * @returns {import('./contentTransition').ContentTransitionState}
 */
export function reduce(state, event, options = {}) {
  const reducedMotion = options.reducedMotion === true;
  switch (event.type) {
    case 'key':
      return onKey(state, event, reducedMotion);
    case 'ready':
      return onReady(state, event, reducedMotion);
    case 'tick':
      return onTick(state, event, reducedMotion);
    default:
      return state;
  }
}

/**
 * The absolute time (ms, in the caller's clock) of the next phase change, or
 * null when the state is waiting for `ready`.
 *
 * @param {import('./contentTransition').ContentTransitionState} state
 * @param {{ reducedMotion?: boolean }} [options]
 * @returns {number | null}
 */
export function nextDeadline(state, options = {}) {
  // Reduced motion can be switched on while a fade is running; end it at once
  // instead of leaving the state machine stuck in a phase it will never show.
  if (options.reducedMotion && (state.phase === 'leaving' || state.phase === 'entering')) {
    return 0;
  }
  switch (state.phase) {
    case 'leaving':
      return state.since + FADE_MS;
    case 'entering':
      return state.since + FADE_MS;
    case 'pending':
      return state.loadStart + SKELETON_DELAY_MS;
    default:
      return null;
  }
}

/**
 * What the component should render for a state.
 *
 * @param {import('./contentTransition').ContentTransitionState} state
 * @returns {import('./contentTransition').ContentTransitionView}
 */
export function view(state) {
  const phase = state.phase;
  const showingOld = phase === 'leaving' || (phase === 'pending' && state.hasOld);
  return {
    showOld: showingOld,
    oldInert: showingOld,
    showSkeleton: phase === 'skeleton' || (phase === 'pending' && !state.hasOld),
    skeletonVisible: phase === 'skeleton',
    showContent: phase === 'shown' || phase === 'entering',
    contentClass:
      phase === 'leaving' ? 'ez-content-leaving' : phase === 'entering' ? 'ez-content-enter' : '',
    busy: phase !== 'shown',
  };
}

function onKey(state, event, reducedMotion) {
  const { key, ready, now } = event;
  if (key === state.key) {
    if (state.ready === ready) return state;
    return onReady(state, { type: 'ready', ready, now }, reducedMotion);
  }

  const hasOld =
    state.phase === 'shown' ||
    state.phase === 'entering' ||
    ((state.phase === 'leaving' || state.phase === 'pending') && state.hasOld);

  // Data that is already there for the new key (a tab, a synchronous view)
  // goes straight in: ready during `leaving` cuts the fade short anyway, and a
  // later `ready` event would never come because `ready` did not change.
  let phase;
  if (reducedMotion) {
    phase = ready ? 'shown' : 'pending';
  } else if (ready) {
    phase = 'entering';
  } else {
    phase = hasOld ? 'leaving' : 'pending';
  }

  return {
    phase,
    key,
    ready,
    loadStart: now,
    since: now,
    // Reserve the previous content's space through `leaving` and `pending`.
    hasOld: (phase === 'leaving' || phase === 'pending') && hasOld,
  };
}

function onReady(state, event, reducedMotion) {
  const { ready, now } = event;
  if (!ready) {
    return state.ready === ready ? state : { ...state, ready };
  }
  if (state.phase === 'shown' || state.phase === 'entering') {
    return state.ready === ready ? state : { ...state, ready };
  }
  return {
    ...state,
    phase: reducedMotion ? 'shown' : 'entering',
    ready,
    since: now,
    hasOld: false,
  };
}

function onTick(state, event, reducedMotion) {
  const { now } = event;
  if (state.ready && (state.phase === 'leaving' || state.phase === 'pending' || state.phase === 'skeleton')) {
    return { ...state, phase: reducedMotion ? 'shown' : 'entering', since: now, hasOld: false };
  }
  switch (state.phase) {
    case 'leaving':
      // Reduced motion switched on mid-fade: end the fade now (nextDeadline
      // answers 0 for this case, so waiting here would re-arm forever).
      if (!reducedMotion && now - state.since < FADE_MS) return state;
      return { ...state, phase: 'pending', since: now };
    case 'pending':
      if (now - state.loadStart < SKELETON_DELAY_MS) return state;
      return { ...state, phase: 'skeleton', since: now, hasOld: false };
    case 'entering':
      if (!reducedMotion && now - state.since < FADE_MS) return state;
      return { ...state, phase: 'shown', since: now, hasOld: false };
    default:
      return state;
  }
}
