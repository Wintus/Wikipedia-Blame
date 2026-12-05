/**
 * Types and guards for application state
 */

/** What the user is searching for: what the form holds and what a result is about. */
export type QueryState = {
	wikiUrl: URL;
	pageTitle: string;
	targetText: string;
	order: 'asc' | 'desc';
	/** The start boundary as submitted; a continuation replaces it with the cursor. */
	startRevId?: number;
	/** The end boundary, kept across continuations. */
	endRevId?: number;
};

/** The `useActionState` initial value: no search has run yet. */
export type InitialState = {
	status: 'initial';
};

/** Every match in search order; the newest match is last. */
export type MatchHistory = readonly [...number[], number];

/** The outcomes that record what the scan has seen: matches and a cursor. */
export type ProgressOutcome =
	| {
			status: 'found';
			matches: MatchHistory;
			/** The last revision the stream yielded. */
			cursor: number;
	  }
	| {
			status: 'exhausted';
			matches: MatchHistory;
			/** The last revision the stream yielded. */
			cursor: number;
	  }
	| {
			status: 'interrupted';
			/** Matches collected before the failure; may be empty. */
			matches: readonly number[];
			/** The last revision the stream yielded, or null when none was seen. */
			cursor: number | null;
			/** The raw failure message, shown behind a disclosure. */
			message: string;
	  };

/** What a completed search produced. */
export type OutcomeState =
	| ProgressOutcome
	| { status: 'not-found' }
	| { status: 'error'; message: string };

/** The whole action state: query, the page it resolved to, and the outcome. */
export type SearchState = QueryState &
	(InitialState | OutcomeState) & {
		pageId: number | null;
	};

/** What `searchAction` returns: a completed search, never `initial`. */
export type SearchOutcomeState = QueryState &
	OutcomeState & {
		pageId: number | null;
	};

/** What the result view renders. */
export type ResultViewState = QueryState & (InitialState | OutcomeState);

/**
 * Whether an outcome recorded what the scan has seen so far.
 *
 * The guard keeps the caller's own shape, so fields outside the outcome stay
 * available after narrowing.
 */
export const hasProgress = <T extends InitialState | OutcomeState>(
	state: T,
): state is T & ProgressOutcome =>
	state.status === 'found' ||
	state.status === 'exhausted' ||
	state.status === 'interrupted';
