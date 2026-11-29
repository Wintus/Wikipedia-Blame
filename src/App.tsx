import './App.css';
import { useActionState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { SearchForm } from './components/SearchForm';
import { ResultView } from './components/ResultView';
import {
	searchAction,
	initSearchState,
	type ResolvePageId,
} from './actions/search';
import { pageIdQueryOptions } from './queries/pageId';
import { type SearchState } from './state';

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

function App() {
	const [searchState, formAction, isPending] = useActionState<
		SearchState,
		FormData
	>(boundSearchAction, initSearchState);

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
					/>
					<ResultView state={searchState} isPending={isPending} />
				</main>
			</div>
			<ReactQueryDevtools initialIsOpen={false} />
		</QueryClientProvider>
	);
}

export default App;
