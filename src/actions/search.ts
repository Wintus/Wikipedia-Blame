import { fetchAllRevisions, isNotFoundError } from '../services/MediaWikiAPIs';
import { scan } from '../lib/async-generator';
import { type SearchOutcomeState, type SearchState } from '../state';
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
 * Resolves the submitted title to a page ID and searches the article's
 * revisions for the first one whose text contains the target text.
 *
 * `resolvePageId` is required so the caller decides how the lookup is
 * performed and cached.
 */
export async function searchAction(
	prevState: SearchState,
	formData: FormData,
	resolvePageId: ResolvePageId,
): Promise<SearchOutcomeState> {
	// Parse form data
	const wikiUrlStr = formData.get('wikiUrl')?.toString();
	const pageTitle = formData.get('pageTitle')?.toString().trim() ?? '';
	const targetText = formData.get('targetText')?.toString() ?? '';
	const orderStr = formData.get('order')?.toString();
	const startRevId = parseRevId(formData.get('startRevId')?.toString());
	const endRevId = parseRevId(formData.get('endRevId')?.toString());

	const submittedWikiUrl =
		wikiUrlStr && URL.canParse(wikiUrlStr) ? new URL(wikiUrlStr) : null;
	const wikiUrl = submittedWikiUrl ?? prevState.wikiUrl;
	const order =
		orderStr === 'asc' || orderStr === 'desc' ? orderStr : prevState.order;
	const query = {
		wikiUrl,
		pageTitle,
		targetText,
		order,
		...(startRevId != null ? { startRevId } : {}),
		...(endRevId != null ? { endRevId } : {}),
	};

	// Validate inputs
	if (submittedWikiUrl == null) {
		return {
			...query,
			pageId: null,
			status: 'error',
			message: `Invalid wiki site selected: ${wikiUrlStr}`,
		};
	}

	if (!pageTitle) {
		return {
			...query,
			pageId: null,
			status: 'error',
			message: 'Please provide a page title to search for',
		};
	}

	if (!targetText) {
		return {
			...query,
			pageId: null,
			status: 'error',
			message: 'Please provide a text to search for',
		};
	}

	let pageId: number;
	try {
		pageId = await resolvePageId(wikiUrl, pageTitle);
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

	const resolvedQuery = { ...query, pageId };

	// build options for fetching revisions
	const options: {
		order: 'asc' | 'desc';
		startRevId?: number;
		endRevId?: number;
	} = {
		order,
		...(startRevId != null ? { startRevId } : {}),
		...(endRevId != null ? { endRevId } : {}),
	};

	try {
		// Fetch all revisions
		const revisions = fetchAllRevisions(wikiUrl, pageId, options);

		// Find the first occurrence of the target text
		const result = await scan(
			(item) => (item.text.includes(targetText) ? item.rev : null),
			revisions,
		);

		switch (result.type) {
			case 'found':
				return {
					...resolvedQuery,
					status: 'found',
					matches: [result.value] as const,
					cursor: result.last.rev,
				};
			case 'end':
				return { ...resolvedQuery, status: 'not-found' };
			case 'error':
				throw result.error;
		}
	} catch (error) {
		console.error('Search failed:', error);
		return {
			...resolvedQuery,
			status: 'error',
			message:
				error instanceof Error ? error.message : 'An unknown error occurred',
		};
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

		it('handles API exceptions gracefully', async () => {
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
				status: 'error',
				message: 'Network error',
			});
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				'Search failed:',
				expect.any(Error),
			);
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
				status: 'error',
				message: 'An unknown error occurred',
			});
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				'Search failed:',
				'Unknown error',
			);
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
	});
}
