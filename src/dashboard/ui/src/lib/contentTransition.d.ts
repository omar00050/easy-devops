/** Types for `contentTransition.js` (the shared content transition state machine). */

export declare const SKELETON_DELAY_MS: 300;
export declare const FADE_MS: 150;

export type ContentTransitionKey = string | number;

export type ContentTransitionPhase = 'shown' | 'leaving' | 'pending' | 'skeleton' | 'entering';

export interface ContentTransitionState {
  phase: ContentTransitionPhase;
  /** The key the current (or incoming) content belongs to. */
  key: ContentTransitionKey;
  ready: boolean;
  /** When the key changed (or the component mounted); drives the skeleton delay. */
  loadStart: number;
  /** When the current phase began; drives the fade durations. */
  since: number;
  /** Whether previous content exists to reserve the space while pending. */
  hasOld: boolean;
}

export type ContentTransitionEvent =
  | { type: 'key'; key: ContentTransitionKey; ready: boolean; now: number }
  | { type: 'ready'; ready: boolean; now: number }
  | { type: 'tick'; now: number };

export interface ContentTransitionOptions {
  reducedMotion?: boolean;
}

export interface ContentTransitionView {
  /** Render the previous content (dimmed while leaving, hidden while pending). */
  showOld: boolean;
  /** The previous content is inert and aria-hidden. */
  oldInert: boolean;
  /** Render a skeleton wrapper. */
  showSkeleton: boolean;
  /** The skeleton is visible (false = space-only reserve). */
  skeletonVisible: boolean;
  /** Render the incoming/current children. */
  showContent: boolean;
  /** Class for the incoming/current content wrapper, or ''. */
  contentClass: '' | 'ez-content-leaving' | 'ez-content-enter';
  /** True until the content is `shown`; drives `aria-busy`. */
  busy: boolean;
}

export declare function initialState(input: {
  key: ContentTransitionKey;
  ready: boolean;
  now: number;
  reducedMotion?: boolean;
}): ContentTransitionState;

export declare function reduce(
  state: ContentTransitionState,
  event: ContentTransitionEvent,
  options?: ContentTransitionOptions
): ContentTransitionState;

export declare function nextDeadline(
  state: ContentTransitionState,
  options?: ContentTransitionOptions
): number | null;

export declare function view(state: ContentTransitionState): ContentTransitionView;
