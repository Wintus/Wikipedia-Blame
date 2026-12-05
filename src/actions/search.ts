import { fetchAllRevisions, isNotFoundError } from '../services/MediaWikiAPIs';
import { type RevisionResult } from '../services/revisionStream';
import { scan } from '../lib/async-generator';
import {
	hasProgress,
	type MatchHistory,
	type QueryState,
	type SearchOutcomeState,
	type SearchState,
} from '../state';
import { WIKI_SITES } from '../wiki';

/** Resolves a wiki article title to its page ID. */
export type ResolvePageId = (
	wikiUrl: URL,
	pageTitle: string,
) => Promise<number>;

/** Parses an optional positive decimal revision ID, ignoring empty and malformed values. */
const parseRevId = (value: string | undefined): number | undefined => {
	if (!value || !/^\d+$/.test(value)) {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * Reads each part that decides whether two searches hit the same revisions.
 *
 * The mapped type is the point: adding a `QueryState` field fails to compile
 * until it is listed here, so the continuation check cannot silently ignore it.
 */
const queryProjection: {
	readonly [K in keyof QueryState]: (query: QueryState) => unknown;
} = {
	wikiUrl: (query) => query.wikiUrl.href,
	pageTitle: (query) => query.pageTitle,
	targetText: (query) => query.targetText,
	order: (query) => query.order,
	startRevId: (query) => query.startRevId,
	endRevId: (query) => query.endRevId,
};

/** Whether two queries describe the same search. */
export const sameQuery = (a: QueryState, b: QueryState): boolean =>
	Object.values(queryProjection).every((project) => project(a) === project(b));

/**
 * Builds a query from the submitted form, falling back to the previous query
 * for a field the form omitted. `App` and `searchAction` share this, so the
 * client and the action cannot disagree about whether the query changed.
 */
export const parseQuery = (
	formData: FormData,
	prevQuery: QueryState,
): { query: QueryState; submittedWikiUrl: URL | null } => {
	const wikiUrlStr = formData.get('wikiUrl')?.toString();
	const pageTitle = formData.get('pageTitle')?.toString().trim() ?? '';
	const targetText = formData.get('targetText')?.toString() ?? '';
	const orderStr = formData.get('order')?.toString();
	const startRevId = parseRevId(formData.get('startRevId')?.toString());
	const endRevId = parseRevId(formData.get('endRevId')?.toString());

	const submittedWikiUrl =
		wikiUrlStr && URL.canParse(wikiUrlStr) ? new URL(wikiUrlStr) : null;
	const wikiUrl = submittedWikiUrl ?? prevQuery.wikiUrl;
	const order =
		orderStr === 'asc' || orderStr === 'desc' ? orderStr : prevQuery.order;
	const query: QueryState = {
		wikiUrl,
		pageTitle,
		targetText,
		order,
		...(startRevId != null ? { startRevId } : {}),
		...(endRevId != null ? { endRevId } : {}),
	};
	return { query, submittedWikiUrl };
};

/** The part of a previous outcome that a continuation reuses. */
type Continuation = {
	matches: readonly number[];
	cursor: number;
	pageId: number;
};

/** Appends a match to the accumulated list, keeping the newest match last. */
const appendMatch = (
	matches: readonly number[],
	match: number,
): MatchHistory => [...matches, match] as const;

/** Narrows a match list to one with at least one match. */
const hasMatches = (matches: readonly number[]): matches is MatchHistory =>
	matches.length > 0;

/** Whether an outcome holds the matches and cursor that a continuation resumes from. */
const isResumable = (
	state: SearchState,
): state is SearchState & { matches: readonly number[]; cursor: number } =>
	hasProgress(state) && state.cursor != null;

/**
 * Resolves the submitted title to a page ID and searches the article's
 * revisions for the first one whose text contains the target text.
 *
 * A submission that marks itself as a continuation resumes from the previous
 * outcome's cursor instead of starting over, provided the query is unchanged.
 * `resolvePageId` is required so the caller decides how the lookup is
 * performed and cached.
 */
export async function searchAction(
	prevState: SearchState,
	formData: FormData,
	resolvePageId: ResolvePageId,
): Promise<SearchOutcomeState> {
	const rawWikiUrl = formData.get('wikiUrl')?.toString();
	const { query, submittedWikiUrl } = parseQuery(formData, prevState);
	// Only `Next` and `Resume` mark the submission; anything else starts fresh.
	const wantsContinuation = formData.get('intent')?.toString() === 'continue';

	// Validate inputs
	if (submittedWikiUrl == null) {
		return {
			...query,
			pageId: null,
			status: 'error',
			message: `Invalid wiki site selected: ${rawWikiUrl}`,
		};
	}

	if (!query.pageTitle) {
		return {
			...query,
			pageId: null,
			status: 'error',
			message: 'Please provide a page title to search for',
		};
	}

	if (!query.targetText) {
		return {
			...query,
			pageId: null,
			status: 'error',
			message: 'Please provide a text to search for',
		};
	}

	/*
	 * A continuation is accepted only when the submission asks for one, the
	 * previous outcome is resumable, the page ID is known, and the whole query
	 * is unchanged. The cursor comes from the outcome, never from the form.
	 * Anything else is a fresh search.
	 */
	let continuation: Continuation | null = null;
	if (
		wantsContinuation &&
		prevState.pageId != null &&
		isResumable(prevState) &&
		sameQuery(prevState, query)
	) {
		continuation = {
			matches: prevState.matches,
			cursor: prevState.cursor,
			pageId: prevState.pageId,
		};
	}

	let pageId: number;
	if (continuation != null) {
		pageId = continuation.pageId;
	} else {
		try {
			pageId = await resolvePageId(query.wikiUrl, query.pageTitle);
		} catch (error) {
			console.error('Page ID lookup failed:', error);
			return {
				...query,
				pageId: null,
				status: 'error',
				message: isNotFoundError(error)
					? 'Page not found.'
					: 'Error fetching page ID.',
			};
		}
	}

	const resolvedQuery = { ...query, pageId };

	// A continuation resumes at the cursor; a fresh search uses the submitted start.
	const effectiveStartRevId = continuation?.cursor ?? query.startRevId;
	const options: {
		order: 'asc' | 'desc';
		startRevId?: number;
		endRevId?: number;
	} = {
		order: query.order,
		...(effectiveStartRevId != null ? { startRevId: effectiveStartRevId } : {}),
		...(query.endRevId != null ? { endRevId: query.endRevId } : {}),
	};

	let revisions: AsyncGenerator<RevisionResult, void, unknown>;
	try {
		revisions = fetchAllRevisions(query.wikiUrl, pageId, options);
	} catch (error) {
		// A failure before the stream starts is not an interruption.
		console.error('Search failed:', error);
		return {
			...resolvedQuery,
			status: 'error',
			message:
				error instanceof Error ? error.message : 'An unknown error occurred',
		};
	}

	/*
	 * Skip the cursor revision and any revision already in matches. The
	 * predicate stays a named closure so it can be replaced later.
	 */
	const containsTarget = (text: string) => text.includes(query.targetText);
	const knownMatches = new Set(continuation?.matches ?? []);
	const isKnown = (rev: number) =>
		rev === continuation?.cursor || knownMatches.has(rev);

	const result = await scan(
		(item) =>
			isKnown(item.rev) || !containsTarget(item.text) ? null : item.rev,
		revisions,
	);

	switch (result.type) {
		case 'found':
			return {
				...resolvedQuery,
				status: 'found',
				matches: appendMatch(continuation?.matches ?? [], result.value),
				cursor: result.last.rev,
			};
		case 'end': {
			/*
			 * A continuation with no earlier match has nothing to show even when
			 * it scanned to the end, so it stays not-found.
			 */
			if (continuation == null) {
				return { ...resolvedQuery, status: 'not-found' };
			}
			if (!hasMatches(continuation.matches)) {
				return { ...resolvedQuery, status: 'not-found' };
			}
			return {
				...resolvedQuery,
				status: 'exhausted',
				matches: continuation.matches,
				cursor: result.last?.rev ?? continuation.cursor,
			};
		}
		case 'error': {
			/*
			 * Keep what the scan already saw: the earlier matches and the last
			 * yielded revision, so a manual resume repeats as little as possible.
			 */
			const matches = continuation?.matches ?? [];
			const cursor = result.last?.rev ?? continuation?.cursor ?? null;
			console.error('Search interrupted:', result.error);
			return {
				...resolvedQuery,
				status: 'interrupted',
				matches,
				cursor,
				message:
					result.error instanceof Error
						? result.error.message
						: 'An unknown error occurred',
			};
		}
	}
}

export const initSearchState = {
	wikiUrl: WIKI_SITES[0].url,
	pageId: null,
	pageTitle: '',
	targetText: '',
	order: 'asc',
	status: 'initial',
} as const satisfies SearchState;

// MARK: in-source tests
if (import.meta.vitest) {
	const { describe, it, expect, vi, beforeEach, afterAll } = import.meta.vitest;

	vi.mock(import('../services/MediaWikiAPIs'), { spy: true });

	const consoleErrorSpy = vi
		.spyOn(console, 'error')
		.mockImplementation(() => {});

	async function* createAsyncGenerator<T>(
		items: ReadonlyArray<T>,
	): AsyncGenerator<T> {
		yield* items;
	}

	async function* createFailingAsyncGenerator(
		errorToThrow: unknown,
	): AsyncGenerator<never> {
		// Yield nothing, just throw immediately
		yield* []; // Ensures it's a valid generator
		throw errorToThrow;
	}

	async function* createFailingAsyncGeneratorAfter<T>(
		items: ReadonlyArray<T>,
		errorToThrow: unknown,
	): AsyncGenerator<T> {
		yield* items;
		throw errorToThrow;
	}

	describe('searchAction', () => {
		const defaultPrevState = {
			wikiUrl: new URL('https://en.wikipedia.org'),
			pageId: null,
			pageTitle: '',
			targetText: '',
			order: 'asc',
			status: 'initial',
		} as const satisfies SearchState;
		const submittedQuery = {
			wikiUrl: new URL('https://en.wikipedia.org/'),
			pageId: 123,
			pageTitle: 'Test Page',
			targetText: 'Test Text',
			order: 'asc',
		} as const;
		const foundPrevState = {
			...submittedQuery,
			status: 'found',
			matches: [2] as const,
			cursor: 2,
		} as const satisfies SearchState;
		const resolvePageId = vi.fn<ResolvePageId>();

		beforeEach(() => {
			vi.resetAllMocks();
			consoleErrorSpy.mockImplementation(() => {});
			resolvePageId.mockResolvedValue(123);
		});

		afterAll(() => {
			consoleErrorSpy.mockRestore();
		});

		const createFormData = (overrides: Record<string, string> = {}) => {
			const formData = new FormData();
			formData.append('wikiUrl', 'https://en.wikipedia.org/');
			formData.append('pageTitle', 'Test Page');
			formData.append('targetText', 'Test Text');

			Object.entries(overrides).forEach(([key, value]) => {
				formData.set(key, value);
			});

			return formData;
		};

		it('validates required inputs and returns error for missing fields', async () => {
			const emptyFormData = new FormData();

			const result = await searchAction(
				defaultPrevState,
				emptyFormData,
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...defaultPrevState,
				pageId: null,
				status: 'error',
				message: expect.any(String),
			});
			expect(resolvePageId).not.toHaveBeenCalled();
		});

		it('resolves the page ID from the submitted title and finds the first match', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(resolvePageId).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				'Test Page',
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('ignores a submitted pageId and resolves from the submitted title', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);

			const result = await searchAction(
				defaultPrevState,
				createFormData({ pageId: '999' }),
				resolvePageId,
			);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('falls back to the previous wiki URL when the submitted URL is invalid', async () => {
			const result = await searchAction(
				defaultPrevState,
				createFormData({ wikiUrl: 'not a url' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				wikiUrl: defaultPrevState.wikiUrl,
				pageId: null,
				status: 'error',
				message: 'Invalid wiki site selected: not a url',
			});
			expect(resolvePageId).not.toHaveBeenCalled();
		});

		it('reports a missing page when the lookup returns 404', async () => {
			const notFound = new Error('Failed to fetch page ID', {
				cause: new Response('Not Found', { status: 404 }),
			});
			resolvePageId.mockRejectedValue(notFound);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				pageId: null,
				status: 'error',
				message: 'Page not found.',
			});
			expect(vi.mocked(fetchAllRevisions)).not.toHaveBeenCalled();
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				'Page ID lookup failed:',
				notFound,
			);
		});

		it('reports other lookup failures without searching', async () => {
			const networkError = new Error('Network error');
			resolvePageId.mockRejectedValue(networkError);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				pageId: null,
				status: 'error',
				message: 'Error fetching page ID.',
			});
			expect(vi.mocked(fetchAllRevisions)).not.toHaveBeenCalled();
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				'Page ID lookup failed:',
				networkError,
			);
		});

		it('keeps an empty page title from the submission', async () => {
			const result = await searchAction(
				defaultPrevState,
				createFormData({ pageTitle: '' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				pageTitle: '',
				pageId: null,
				status: 'error',
				message: 'Please provide a page title to search for',
			});
			expect(resolvePageId).not.toHaveBeenCalled();
		});

		it('keeps an empty target text from the submission', async () => {
			const result = await searchAction(
				defaultPrevState,
				createFormData({ targetText: '' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				targetText: '',
				pageId: null,
				status: 'error',
				message: 'Please provide a text to search for',
			});
			expect(resolvePageId).not.toHaveBeenCalled();
		});

		it('uses the previous order for both the state and the fetch when the submitted order is invalid', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);

			const result = await searchAction(
				{ ...defaultPrevState, order: 'desc' },
				createFormData({ order: 'sideways' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				order: 'desc',
				status: 'found',
				matches: [2],
				cursor: 2,
			});
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				{ order: 'desc' },
			);
		});

		it('handles text not found in revisions', async () => {
			// Mock successful revision fetch, but no text found
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Another text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'not-found',
			});
		});

		it('keeps a failure before any revision as an interrupted scan', async () => {
			// Mock API throwing an exception
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createFailingAsyncGenerator(new Error('Network error')),
			);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'interrupted',
				matches: [],
				cursor: null,
				message: 'Network error',
			});
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				'Search interrupted:',
				expect.any(Error),
			);
		});

		it('keeps the last scanned revision when a fresh scan is interrupted', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createFailingAsyncGeneratorAfter(
					[
						{ rev: 1, text: 'Some text' },
						{ rev: 2, text: 'Another text' },
					],
					new Error('Network error'),
				),
			);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'interrupted',
				matches: [],
				cursor: 2,
				message: 'Network error',
			});
		});

		it('handles non-Error exceptions', async () => {
			// Mock API throwing a non-Error object
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createFailingAsyncGenerator('Unknown error'),
			);

			const result = await searchAction(
				defaultPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'interrupted',
				matches: [],
				cursor: null,
				message: 'An unknown error occurred',
			});
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				'Search interrupted:',
				'Unknown error',
			);
		});

		it('keeps the accumulated matches when a continuation is interrupted', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createFailingAsyncGeneratorAfter(
					[
						{ rev: 2, text: 'Contains Test Text' },
						{ rev: 3, text: 'More text' },
					],
					new Error('Network error'),
				),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'interrupted',
				matches: [2],
				cursor: 3,
				message: 'Network error',
			});
		});

		it('keeps the previous cursor when a continuation yields nothing', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createFailingAsyncGenerator(new Error('Network error')),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'interrupted',
				matches: [2],
				cursor: 2,
				message: 'Network error',
			});
		});

		it('resumes an interrupted continuation that has matches', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
					{ rev: 4, text: 'Contains Test Text again' },
				]),
			);
			const previous = {
				...submittedQuery,
				status: 'interrupted',
				matches: [2],
				cursor: 3,
				message: 'Network error',
			} as const satisfies SearchState;

			const result = await searchAction(
				previous,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(resolvePageId).not.toHaveBeenCalled();
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc', startRevId: 3 },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2, 4],
				cursor: 4,
			});
		});

		it('reports not-found when a zero-match continuation reaches the end', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([{ rev: 3, text: 'More text' }]),
			);
			const previous = {
				...submittedQuery,
				status: 'interrupted',
				matches: [],
				cursor: 2,
				message: 'Network error',
			} as const satisfies SearchState;

			const result = await searchAction(
				previous,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'not-found',
			});
		});

		it('ignores a continue request when the interrupted scan has no cursor', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);
			const previous = {
				...submittedQuery,
				status: 'interrupted',
				matches: [],
				cursor: null,
				message: 'Network error',
			} as const satisfies SearchState;

			const result = await searchAction(
				previous,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(resolvePageId).toHaveBeenCalled();
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('calls fetchAllRevisions with endRevId when provided in form data', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const formData = createFormData({ endRevId: '456' });

			await searchAction(defaultPrevState, formData, resolvePageId);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc', endRevId: 456 },
			);
		});

		it('calls fetchAllRevisions without endRevId when not provided in form data', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const formData = createFormData(); // No endRevId

			await searchAction(defaultPrevState, formData, resolvePageId);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' }, // No endRevId
			);
		});

		it('ignores malformed boundaries and treats them as absent', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);

			const formData = createFormData({
				startRevId: '123abc',
				endRevId: '-456',
			});

			const result = await searchAction(
				defaultPrevState,
				formData,
				resolvePageId,
			);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('calls fetchAllRevisions with order when provided in form data', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const formData = createFormData({ order: 'desc' });

			await searchAction(defaultPrevState, formData, resolvePageId);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'desc' },
			);
		});

		it('returns the correct order in the search state', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const formDataAsc = createFormData({ order: 'asc' });
			const resultAsc = await searchAction(
				{ ...defaultPrevState, order: 'asc' },
				formDataAsc,
				resolvePageId,
			);
			expect(resultAsc.order).toBe('asc');

			const formDataDesc = createFormData({ order: 'desc' });
			const resultDesc = await searchAction(
				{ ...defaultPrevState, order: 'desc' },
				formDataDesc,
				resolvePageId,
			);
			expect(resultDesc.order).toBe('desc');
		});

		it('calls fetchAllRevisions with startRevId when provided in form data', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);
			resolvePageId.mockResolvedValue(456);

			const formData = createFormData({ startRevId: '123' });

			await searchAction(defaultPrevState, formData, resolvePageId);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				456,
				{ order: 'asc', startRevId: 123 },
			);
		});

		it('calls fetchAllRevisions with startRevId and endRevId when provided', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);
			resolvePageId.mockResolvedValue(456);

			const formData = createFormData({
				startRevId: '123',
				endRevId: '789',
			});

			await searchAction(defaultPrevState, formData, resolvePageId);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				456,
				{ order: 'asc', startRevId: 123, endRevId: 789 },
			);
		});

		it('keeps the submitted boundaries in the outcome', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);
			resolvePageId.mockResolvedValue(456);

			const formData = createFormData({
				startRevId: '123',
				endRevId: '789',
			});

			const result = await searchAction(
				defaultPrevState,
				formData,
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				pageId: 456,
				startRevId: 123,
				endRevId: 789,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('continues from the cursor and reuses the page ID', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
					{ rev: 4, text: 'Contains Test Text again' },
				]),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(resolvePageId).not.toHaveBeenCalled();
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc', startRevId: 2 },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2, 4],
				cursor: 4,
			});
		});

		it('treats a submission without a continue intent as a fresh search', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData(),
				resolvePageId,
			);

			expect(resolvePageId).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				'Test Page',
			);
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('treats a resumable outcome without a page ID as a fresh search', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);
			const previous = {
				...foundPrevState,
				pageId: null,
			} as const satisfies SearchState;

			const result = await searchAction(
				previous,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(resolvePageId).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				'Test Page',
			);
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('treats an edited query as a fresh search', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Other Text here' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData({ intent: 'continue', targetText: 'Other Text' }),
				resolvePageId,
			);

			expect(resolvePageId).toHaveBeenCalled();
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				targetText: 'Other Text',
				status: 'found',
				matches: [1],
				cursor: 1,
			});
		});

		it('ignores a continue request when the previous outcome is not resumable', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains Test Text' },
				]),
			);
			const previous = {
				...submittedQuery,
				status: 'not-found',
			} as const satisfies SearchState;

			const result = await searchAction(
				previous,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(resolvePageId).toHaveBeenCalled();
			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc' },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'found',
				matches: [2],
				cursor: 2,
			});
		});

		it('reports exhausted when a continuation finds no new match', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 3, text: 'More text' },
				]),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'exhausted',
				matches: [2],
				cursor: 3,
			});
		});

		it('keeps the previous cursor when a continuation yields nothing', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator<{ rev: number; text: string }>([]),
			);

			const result = await searchAction(
				foundPrevState,
				createFormData({ intent: 'continue' }),
				resolvePageId,
			);

			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				status: 'exhausted',
				matches: [2],
				cursor: 2,
			});
		});

		it('keeps the end boundary and skips revisions already in matches', async () => {
			vi.mocked(fetchAllRevisions).mockImplementation(() =>
				createAsyncGenerator([
					{ rev: 4, text: 'Contains Test Text' },
					{ rev: 2, text: 'Contains Test Text' },
					{ rev: 6, text: 'Contains Test Text again' },
				]),
			);
			const previous = {
				...foundPrevState,
				matches: [2, 4] as const,
				cursor: 4,
				endRevId: 999,
			};

			const result = await searchAction(
				previous,
				createFormData({ intent: 'continue', endRevId: '999' }),
				resolvePageId,
			);

			expect(vi.mocked(fetchAllRevisions)).toHaveBeenCalledWith(
				submittedQuery.wikiUrl,
				123,
				{ order: 'asc', startRevId: 4, endRevId: 999 },
			);
			expect(result).toEqual<SearchOutcomeState>({
				...submittedQuery,
				endRevId: 999,
				status: 'found',
				matches: [2, 4, 6],
				cursor: 6,
			});
		});
	});

	describe('sameQuery', () => {
		const query = {
			wikiUrl: new URL('https://en.wikipedia.org'),
			pageTitle: 'Test Page',
			targetText: 'Test Text',
			order: 'asc',
		} as const satisfies QueryState;

		it('ignores how the wiki URL is spelled', () => {
			expect(
				sameQuery(query, {
					...query,
					wikiUrl: new URL('https://en.wikipedia.org/'),
				}),
			).toBe(true);
		});

		it('reports a changed field', () => {
			expect(sameQuery(query, { ...query, targetText: 'Other Text' })).toBe(
				false,
			);
		});
	});

	describe('parseQuery', () => {
		const previous = {
			wikiUrl: new URL('https://en.wikipedia.org'),
			pageTitle: 'Previous Page',
			targetText: 'Previous Text',
			order: 'desc',
		} as const satisfies QueryState;

		it('falls back to the previous query for fields the form omits', () => {
			const { query } = parseQuery(new FormData(), previous);

			expect(query).toEqual<QueryState>({
				wikiUrl: previous.wikiUrl,
				pageTitle: '',
				targetText: '',
				order: 'desc',
			});
		});

		it('reports a submitted wiki URL that cannot be parsed', () => {
			const formData = new FormData();
			formData.set('wikiUrl', 'not a url');

			expect(parseQuery(formData, previous).submittedWikiUrl).toBeNull();
		});
	});
}
