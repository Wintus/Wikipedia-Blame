import { queryOptions } from '@tanstack/react-query';
import { fetchPageId, isNotFoundError } from '../services/MediaWikiAPIs';

/**
 * Query options for a page ID lookup.
 *
 * Callers that pass the same wiki and title share one cache entry, so a
 * pre-submit lookup and a submit-time lookup reuse the same result.
 */
export const pageIdQueryOptions = (wikiUrl: URL, pageTitle: string) =>
	queryOptions({
		queryKey: ['pageId', wikiUrl.href, pageTitle],
		queryFn: ({ signal }) =>
			pageTitle ? fetchPageId(wikiUrl, pageTitle, signal) : null,
		// Don't retry 404s: they are reported as "Page not found."
		retry: (failureCount, error) => !isNotFoundError(error) && failureCount < 1,
	});

// MARK: in-source tests
if (import.meta.vitest) {
	const { describe, it, expect, vi, afterEach } = import.meta.vitest;
	const { QueryClient } = await import('@tanstack/react-query');
	const MediaWikiAPIs = await import('../services/MediaWikiAPIs');

	describe('pageIdQueryOptions', () => {
		const wikiUrl = new URL('https://en.wikipedia.org');

		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('keys the lookup by wiki URL and title', () => {
			const options = pageIdQueryOptions(wikiUrl, 'Test Page');

			expect(options.queryKey).toEqual([
				'pageId',
				'https://en.wikipedia.org/',
				'Test Page',
			]);
		});

		it('does not request an empty title', async () => {
			vi.spyOn(MediaWikiAPIs, 'fetchPageId');
			const client = new QueryClient();

			const pageId = await client.fetchQuery(pageIdQueryOptions(wikiUrl, ''));

			expect(pageId).toBeNull();
			expect(MediaWikiAPIs.fetchPageId).not.toHaveBeenCalled();
		});

		it('serves a submit-time lookup from the pre-submit cache entry', async () => {
			vi.spyOn(MediaWikiAPIs, 'fetchPageId');
			const client = new QueryClient({
				defaultOptions: {
					queries: { staleTime: 1 * 60 * 60 * 1000 },
				},
			});
			const options = pageIdQueryOptions(wikiUrl, 'Test Page');
			client.setQueryData(options.queryKey, 123);

			const pageId = await client.fetchQuery(options);

			expect(pageId).toBe(123);
			expect(MediaWikiAPIs.fetchPageId).not.toHaveBeenCalled();
		});
	});
}
