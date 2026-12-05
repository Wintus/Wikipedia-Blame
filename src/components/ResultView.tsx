import {
	hasProgress,
	type InitialState,
	type MatchHistory,
	type OutcomeState,
	type QueryState,
	type ResultViewState,
} from '../state';

/**
 * What `isPending` is running: a fresh search replaces the result card, a
 * continuation keeps it. The value matters only while `isPending`, so a fresh
 * search is the default and there is no idle variant.
 */
export type PendingKind = 'search' | 'next';

type Props = {
	state: ResultViewState;
	isPending?: boolean;
	pendingKind?: PendingKind;
	/** Continues from the current cursor; the app builds the form data. */
	onContinue?: (() => void) | undefined;
};

/**
 * Gets the URL for a specific revision.
 * `oldid` selects the revision; `diff=prev` (ascending) shows the change that
 * introduced the found text, `diff=next` (descending) the change that removed
 * it.
 */
const getRevisionUrl = (
	wikiUrl: URL | string,
	revId: number,
	order?: 'asc' | 'desc',
): URL => {
	const url = new URL('/w/index.php', wikiUrl);
	url.searchParams.set('oldid', revId.toString());
	if (order) {
		url.searchParams.set('diff', order === 'asc' ? 'prev' : 'next');
	}
	return url;
};

/**
 * Gets the newest match of a non-empty list.
 */
const latestMatch = (matches: MatchHistory): number => matches.at(-1)!;

/**
 * Keeps the status switch exhaustive: adding a status without a case becomes a
 * type error.
 */
const assertNever = (value: never): never => {
	throw new Error(`Unhandled search status: ${String(value)}`);
};

/**
 * Renders the text of the status region. Only the latest change belongs here,
 * so a continuation does not re-announce the accumulated list.
 */
function StatusSummary({ state, isPending, pendingKind }: Props) {
	if (isPending) {
		return pendingKind === 'next'
			? 'Searching for the next occurrence...'
			: 'Searching...';
	}

	switch (state.status) {
		case 'initial':
			return null;
		case 'error':
			return <span className="error-message">{state.message}</span>;
		case 'not-found':
			return "Text not found in the article's revision history.";
		case 'found':
			return `Occurrence found at revision ${latestMatch(state.matches)}.`;
		case 'exhausted':
			return 'No more occurrences in the searched range.';
		case 'interrupted':
			return 'Search interrupted before it finished.';
		default:
			return assertNever(state);
	}
}

/**
 * Lists the accumulated matches as links to their revisions.
 */
function MatchList({ state }: { state: ResultViewState }) {
	if (!hasProgress(state) || state.matches.length === 0) {
		return null;
	}

	const { matches } = state;

	return (
		<ol className="match-list">
			{matches.map((revisionId) => (
				<li key={revisionId}>
					<a
						href={getRevisionUrl(
							state.wikiUrl,
							revisionId,
							state.order,
						).toString()}
						target="_blank"
						rel="noopener noreferrer"
					>
						Revision {revisionId}
					</a>
				</li>
			))}
		</ol>
	);
}

/**
 * Renders the card for the current result, or nothing before the first search.
 * A pending continuation keeps the previous card so the list stays visible.
 */
function ResultBody({ state, isPending, pendingKind, onContinue }: Props) {
	if (isPending && pendingKind !== 'next') {
		return null;
	}

	switch (state.status) {
		case 'initial':
		case 'error':
		case 'not-found':
			return null;
		case 'found':
		case 'exhausted':
			return (
				<div className="result-view success">
					<h2>Occurrences Found</h2>
					<dl className="result-details">
						<dt>Article</dt>
						<dd>{state.pageTitle.trim()}</dd>
						<dt>Text</dt>
						<dd>
							<q>{state.targetText}</q>
						</dd>
					</dl>
					<MatchList state={state} />
					{state.status === 'found' && (
						<button type="button" onClick={onContinue} disabled={isPending}>
							Next occurrence
						</button>
					)}
				</div>
			);
		case 'interrupted':
			return (
				<div className="result-view interrupted">
					<MatchList state={state} />
					<details>
						<summary>Show details</summary>
						<pre>{state.message}</pre>
					</details>
					{state.cursor != null && (
						<button type="button" onClick={onContinue} disabled={isPending}>
							Resume search
						</button>
					)}
				</div>
			);
		default:
			return assertNever(state);
	}
}

/**
 * Displays the outcome of a search and owns the "no search yet" state, so it
 * stays mounted from the start. Only the summary is a status region: it exists
 * before any result, so screen readers announce each change without repeating
 * the match list.
 */
export function ResultView({
	state,
	isPending = false,
	pendingKind = 'search',
	onContinue,
}: Props) {
	return (
		<div className="result-view-container">
			<p className="result-summary" role="status">
				<StatusSummary
					state={state}
					isPending={isPending}
					pendingKind={pendingKind}
				/>
			</p>
			<ResultBody
				state={state}
				isPending={isPending}
				pendingKind={pendingKind}
				onContinue={onContinue}
			/>
		</div>
	);
}

// MARK: in-source tests
if (import.meta.vitest) {
	const { describe, it, expect, vi } = import.meta.vitest;
	const { render, screen } = await import('@testing-library/react');

	describe('ResultView', () => {
		const createState = (
			result: InitialState | OutcomeState,
			query: Partial<QueryState> = {},
		): ResultViewState => ({
			wikiUrl: new URL('https://en.wikipedia.org'),
			pageTitle: '',
			targetText: '',
			order: 'asc',
			...query,
			...result,
		});

		const foundState = () =>
			createState(
				{ status: 'found', matches: [12345], cursor: 12345 },
				{ pageTitle: 'Test Article', targetText: 'Test Text' },
			);

		it('renders nothing before the first search', () => {
			render(<ResultView state={createState({ status: 'initial' })} />);

			expect(screen.queryByText(/occurrences found/i)).toBeNull();
			expect(screen.getByRole('status').textContent).toBe('');
		});

		it('displays pending state when isPending is true', () => {
			render(
				<ResultView
					state={createState({ status: 'initial' })}
					isPending={true}
				/>,
			);

			expect(screen.getByText(/searching/i)).toBeTruthy();
		});

		it('prioritizes isPending over the result state', () => {
			render(<ResultView state={foundState()} isPending={true} />);

			expect(screen.getByText(/searching/i)).toBeTruthy();
			expect(screen.queryByText(/occurrences found/i)).toBeNull();
		});

		it('keeps the list visible while the next occurrence is pending', () => {
			render(
				<ResultView
					state={foundState()}
					isPending={true}
					pendingKind="next"
					onContinue={vi.fn()}
				/>,
			);

			expect(
				screen.getByText(/searching for the next occurrence/i),
			).toBeTruthy();
			expect(
				screen.getByRole('link', { name: /revision 12345/i }),
			).toBeTruthy();
			expect(
				screen.getByRole('button', { name: /next occurrence/i }),
			).toBeDisabled();
		});

		it('replaces the list when a fresh search is pending', () => {
			render(
				<ResultView
					state={foundState()}
					isPending={true}
					pendingKind="search"
				/>,
			);

			expect(screen.getByText(/^searching\.\.\.$/i)).toBeTruthy();
			expect(
				screen.queryByRole('link', { name: /revision 12345/i }),
			).toBeNull();
		});

		it('displays error state', () => {
			const errorState = createState({
				status: 'error',
				message: 'Test error message',
			});
			render(<ResultView state={errorState} />);

			expect(screen.getByText(/test error message/i)).toBeTruthy();
		});

		it('displays not found state', () => {
			const notFoundState = createState(
				{ status: 'not-found' },
				{ pageTitle: 'Test Page', targetText: 'Test Text' },
			);
			render(<ResultView state={notFoundState} />);

			expect(screen.getByText(/text not found/i)).toBeTruthy();
		});

		it('displays the exhausted state with the accumulated list', () => {
			const exhaustedState = createState({
				status: 'exhausted',
				matches: [12345],
				cursor: 12345,
			});
			render(<ResultView state={exhaustedState} />);

			expect(screen.getByText(/no more occurrences/i)).toBeTruthy();
			expect(
				screen.getByRole('link', { name: /revision 12345/i }),
			).toBeTruthy();
			expect(screen.queryByRole('button')).toBeNull();
		});

		it('summarizes an interrupted scan and hides the raw error', () => {
			const interruptedState = createState({
				status: 'interrupted',
				matches: [],
				cursor: 2,
				message: 'Network error',
			});
			render(<ResultView state={interruptedState} />);

			expect(screen.getByText(/search interrupted/i)).toBeTruthy();
			expect(
				screen.getByText('Network error').closest('details'),
			).not.toBeNull();
		});

		it('offers resume only when an interrupted scan has a cursor', () => {
			const withCursor = createState({
				status: 'interrupted',
				matches: [],
				cursor: 2,
				message: 'Network error',
			});
			const { unmount } = render(
				<ResultView state={withCursor} onContinue={vi.fn()} />,
			);
			expect(
				screen.getByRole('button', { name: /resume search/i }),
			).toBeTruthy();
			unmount();

			const withoutCursor = createState({
				status: 'interrupted',
				matches: [],
				cursor: null,
				message: 'Network error',
			});
			render(<ResultView state={withoutCursor} onContinue={vi.fn()} />);
			expect(
				screen.queryByRole('button', { name: /resume search/i }),
			).toBeNull();
		});

		it('displays successful result with full details', () => {
			render(<ResultView state={foundState()} />);

			expect(
				screen.getByRole('heading', {
					level: 2,
					name: /occurrences found/i,
				}),
			).toBeTruthy();
			expect(screen.getByText(/test article/i)).toBeTruthy();
			expect(screen.getByText('Test Text').closest('q')).not.toBeNull();
			expect(
				screen.getByRole('link', { name: /revision 12345/i }),
			).toBeTruthy();
		});

		it('renders the query details as a definition list', () => {
			const { container } = render(<ResultView state={foundState()} />);

			const details = container.querySelector('dl.result-details');
			expect(details).not.toBeNull();

			const terms = screen.getAllByRole('term');
			const definitions = screen.getAllByRole('definition');

			expect(terms.map((term) => term.textContent)).toEqual([
				'Article',
				'Text',
			]);
			expect(definitions).toHaveLength(2);
			expect(definitions[0]?.closest('dl')).toBe(details);
		});

		it('links every match and includes the revision ID in its name', () => {
			const multiState = createState({
				status: 'found',
				matches: [12345, 67890],
				cursor: 67890,
			});
			render(<ResultView state={multiState} />);

			const first = screen.getByRole('link', { name: /revision 12345/i });
			const last = screen.getByRole('link', { name: /revision 67890/i });
			expect(first.getAttribute('href')).toBe(
				'https://en.wikipedia.org/w/index.php?oldid=12345&diff=prev',
			);
			expect(last.getAttribute('href')).toBe(
				'https://en.wikipedia.org/w/index.php?oldid=67890&diff=prev',
			);
		});

		it('offers the next occurrence from a found state', () => {
			const onContinue = vi.fn();
			render(<ResultView state={foundState()} onContinue={onContinue} />);

			screen.getByRole('button', { name: /next occurrence/i }).click();

			expect(onContinue).toHaveBeenCalledTimes(1);
		});

		it('announces only the summary, not the match list', () => {
			render(<ResultView state={foundState()} />);

			const region = screen.getByRole('status');

			expect(region.textContent).toBe('Occurrence found at revision 12345.');
			expect(region.querySelector('ol')).toBeNull();
		});
	});
}
