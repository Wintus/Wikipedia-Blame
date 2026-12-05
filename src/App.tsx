import './App.css';
import {
	startTransition,
	useActionState,
	useEffect,
	useRef,
	useState,
} from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { SearchForm } from './components/SearchForm';
import { ResultView, type PendingKind } from './components/ResultView';
import {
	searchAction,
	initSearchState,
	parseQuery,
	sameQuery,
	type ResolvePageId,
} from './actions/search';
import { pageIdQueryOptions } from './queries/pageId';
import {
	hasProgress,
	type SearchOutcomeState,
	type SearchState,
} from './state';

const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			staleTime: 1 * 60 * 60 * 1000, // 1 hour (page IDs are immutable)
			retry: 1,
		},
	},
});

// Resolve through the query cache so a submit reuses the lookup that
// `PageTitleInput` already ran for the same wiki and title.
const resolvePageId: ResolvePageId = async (wikiUrl, pageTitle) => {
	const pageId = await queryClient.fetchQuery(
		pageIdQueryOptions(wikiUrl, pageTitle),
	);
	if (pageId == null) {
		throw new Error('Page ID not found');
	}
	return pageId;
};

const boundSearchAction = (prevState: SearchState, formData: FormData) =>
	searchAction(prevState, formData, resolvePageId);

/** The cursor to continue from, or null when the outcome cannot resume. */
const resumableCursor = (state: SearchState): number | null =>
	hasProgress(state) ? state.cursor : null;

function App() {
	const [searchState, formAction, isPending] = useActionState<
		SearchState,
		FormData
	>(boundSearchAction, initSearchState);
	const [pendingKind, setPendingKind] = useState<PendingKind>('search');
	const formRef = useRef<HTMLFormElement>(null);
	/*
	 * A synchronous guard: two clicks can arrive before `isPending` rerenders
	 * the button, so the disabled attribute alone does not prevent a double
	 * dispatch. It clears only when the run settles: a continuation dispatches
	 * directly, so a later Next click never passes through the form and its
	 * start cannot mark that the previous run finished.
	 */
	const continuationInFlight = useRef(false);

	useEffect(() => {
		if (!isPending) {
			continuationInFlight.current = false;
		}
	}, [isPending]);

	/*
	 * A continuation reads the live form instead of mirroring it into React
	 * state (ADR-007). It stays a continuation only while the form still
	 * matches the query that produced the cursor; an edited form makes the
	 * same click a fresh search, and the pending UI has to say so.
	 */
	const handleContinue = () => {
		if (continuationInFlight.current || formRef.current == null) {
			return;
		}
		const cursor = resumableCursor(searchState);
		if (cursor == null) {
			return;
		}
		const formData = new FormData(formRef.current);
		const formQuery = parseQuery(formData, searchState);
		const continuing =
			formQuery.submittedWikiUrl != null &&
			sameQuery(searchState, formQuery.query);
		continuationInFlight.current = true;
		setPendingKind(continuing ? 'next' : 'search');
		if (continuing) {
			formData.set('intent', 'continue');
		}
		startTransition(() => formAction(formData));
	};

	return (
		<QueryClientProvider client={queryClient}>
			<div className="app">
				<header>
					<h1>Wikipedia Blame</h1>
					<p>Find an occurrence of text in a Wikipedia article</p>
				</header>
				<main>
					<SearchForm
						formAction={formAction}
						isPending={isPending}
						state={searchState}
						formRef={formRef}
						onSearchStart={() => setPendingKind('search')}
					/>
					<ResultView
						state={searchState}
						isPending={isPending}
						pendingKind={pendingKind}
						onContinue={handleContinue}
					/>
				</main>
			</div>
			<ReactQueryDevtools initialIsOpen={false} />
		</QueryClientProvider>
	);
}

export default App;

// MARK: in-source tests
if (import.meta.vitest) {
	const { describe, it, expect, vi, beforeEach, afterAll } = import.meta.vitest;
	const { render, screen, act, fireEvent, waitFor } =
		await import('@testing-library/react');
	const { userEvent } = await import('@testing-library/user-event');
	const searchModule = await import('./actions/search');
	const MediaWikiAPIs = await import('./services/MediaWikiAPIs');

	vi.mock(import('./actions/search'), { spy: true });

	describe('App', () => {
		const initialQuery = {
			wikiUrl: new URL('https://en.wikipedia.org'),
			pageTitle: 'Albert Einstein',
			targetText: 'relativity',
			order: 'asc',
		} as const;

		const foundOutcome = {
			...initialQuery,
			pageId: 123,
			status: 'found',
			matches: [42],
			cursor: 42,
		} as const;

		beforeEach(() => {
			vi.resetAllMocks();
			vi.spyOn(MediaWikiAPIs, 'fetchPageId').mockResolvedValue(123);
		});

		afterAll(() => {
			vi.restoreAllMocks();
		});

		const fillAndSearch = async (user: ReturnType<typeof userEvent.setup>) => {
			await user.type(
				screen.getByLabelText(/Wiki Article Title:/i),
				'Albert Einstein',
			);
			await user.type(screen.getByLabelText(/Text to Find:/i), 'relativity');
			await user.click(
				screen.getByRole('button', { name: /Find An Occurrence/i }),
			);
		};

		it('continues from the cursor using the current form values', async () => {
			const user = userEvent.setup();
			vi.mocked(searchModule.searchAction).mockResolvedValueOnce(foundOutcome);
			render(<App />);

			await fillAndSearch(user);

			const next = await screen.findByRole('button', {
				name: /next occurrence/i,
			});
			vi.mocked(searchModule.searchAction).mockResolvedValueOnce({
				...foundOutcome,
				status: 'exhausted',
				cursor: 43,
			});

			await user.click(next);

			await waitFor(() =>
				expect(searchModule.searchAction).toHaveBeenCalledTimes(2),
			);
			const formData = vi.mocked(searchModule.searchAction).mock
				.calls[1]?.[1] as FormData;
			expect(formData.get('intent')).toBe('continue');
			expect(formData.get('pageTitle')).toBe('Albert Einstein');
			expect(formData.get('targetText')).toBe('relativity');

			expect(await screen.findByText(/no more occurrences/i)).toBeTruthy();
		});

		it('does not drop a continuation once the previous run settles', async () => {
			const user = userEvent.setup();
			vi.mocked(searchModule.searchAction).mockResolvedValueOnce(foundOutcome);
			render(<App />);

			await fillAndSearch(user);

			vi.mocked(searchModule.searchAction).mockResolvedValueOnce({
				...foundOutcome,
				matches: [42, 44] as const,
				cursor: 44,
			});
			await user.click(
				await screen.findByRole('button', { name: /next occurrence/i }),
			);

			// The first continuation lands with its own result.
			expect(
				await screen.findByRole('link', { name: /revision 44/i }),
			).toBeTruthy();

			vi.mocked(searchModule.searchAction).mockResolvedValueOnce({
				...foundOutcome,
				status: 'exhausted',
				matches: [42, 44] as const,
				cursor: 45,
			});
			await user.click(
				screen.getByRole('button', { name: /next occurrence/i }),
			);

			// A guard left latched by the first click would swallow this one.
			await waitFor(() =>
				expect(searchModule.searchAction).toHaveBeenCalledTimes(3),
			);
			const formData = vi.mocked(searchModule.searchAction).mock
				.calls[2]?.[1] as FormData;
			expect(formData.get('intent')).toBe('continue');
			expect(await screen.findByText(/no more occurrences/i)).toBeTruthy();
		});

		it('replaces the card when the form changed before Next', async () => {
			const user = userEvent.setup();
			vi.mocked(searchModule.searchAction).mockResolvedValueOnce(foundOutcome);
			render(<App />);

			await fillAndSearch(user);
			await screen.findByRole('link', { name: /revision 42/i });

			const textArea = screen.getByLabelText(/text to find/i);
			await user.clear(textArea);
			await user.type(textArea, 'gravity');

			let resolveNext: ((state: SearchOutcomeState) => void) | undefined;
			vi.mocked(searchModule.searchAction).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveNext = resolve;
					}),
			);

			await user.click(
				screen.getByRole('button', { name: /next occurrence/i }),
			);

			// The edited form turns the click into a fresh search, which replaces
			// the previous card instead of keeping it under a "next" summary.
			expect(screen.getByRole('status').textContent).toBe('Searching...');
			expect(
				screen.queryByText(/searching for the next occurrence/i),
			).toBeNull();
			expect(screen.queryByRole('link', { name: /revision 42/i })).toBeNull();

			const formData = vi.mocked(searchModule.searchAction).mock
				.calls[1]?.[1] as FormData;
			expect(formData.get('intent')).toBeNull();
			expect(formData.get('targetText')).toBe('gravity');

			await act(async () => {
				resolveNext?.({ ...foundOutcome, targetText: 'gravity' });
			});
			expect(
				await screen.findByText(/occurrence found at revision 42/i),
			).toBeTruthy();
		});

		it('drops a second continuation click before the transition settles', async () => {
			const user = userEvent.setup();
			vi.mocked(searchModule.searchAction).mockResolvedValueOnce(foundOutcome);
			render(<App />);

			await fillAndSearch(user);

			const next = await screen.findByRole('button', {
				name: /next occurrence/i,
			});
			const nextOutcome = {
				...foundOutcome,
				matches: [42, 44] as const,
				cursor: 44,
			} as const satisfies SearchOutcomeState;
			let resolveNext: ((state: SearchOutcomeState) => void) | undefined;
			vi.mocked(searchModule.searchAction).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveNext = resolve;
					}),
			);

			await act(async () => {
				fireEvent.click(next);
				fireEvent.click(next);
			});

			expect(searchModule.searchAction).toHaveBeenCalledTimes(2);

			await act(async () => {
				resolveNext?.(nextOutcome);
			});
		});
	});
}
