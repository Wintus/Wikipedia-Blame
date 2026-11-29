# Wikipedia Blame: Architecture Overview

How one search travels from the form to a revision ID. This document owns the system's boundaries and invariants; decisions live in `docs/adr/`, cross-module contracts in `docs/implementation-notes.md`, and local mechanics next to the code they describe.

## Flow

```mermaid
graph TD
	A[PageTitleInput] -->|pre-submit feedback| B[SearchForm]
	B -->|wiki URL, title, text| C[searchAction]
	C -->|resolvePageId| H[page ID query cache]
	C -->|page ID, range, order| D[fetchAllRevisions]
	D -->|rev and text| E[findMap]
	E -->|first match| C
	C -->|one SearchOutcomeState| F[App: useActionState]
	F -->|query| B
	F -->|outcome| G[ResultView]
```

1. `PageTitleInput` looks the article title up while the user types, for feedback only.
2. Submitting the form runs `searchAction`, which validates the query and resolves the page ID from the submitted title through the injected resolver (the same query cache).
3. The action streams revisions through `fetchAllRevisions` and asks `findMap` for the first revision whose text contains the target.
4. The action returns a single `SearchOutcomeState`; `useActionState` stores it in the `SearchState` union and re-renders the form and `ResultView` from it.

## Components

- `App` owns `useActionState` and the `QueryClient`, and binds the cached page ID resolver passed to `searchAction`.
- `SearchForm` composes the wiki selector, the title input, the text field and the optional range and order controls into one form.
- `PageTitleInput` gives pre-submit feedback on the title.
- `ResultView` renders the outcome of the last search.

## State

`SearchState` is `QueryState` (what the user asked for), `OutcomeState` (what the search produced, keyed by `status`) and the resolved `pageId`. `InitialState` is the `useActionState` initial value; `searchAction` returns `SearchOutcomeState`, which excludes it. Validation and lookup failures carry `pageId: null`; a resolved search always carries the ID it used. `isPending` owns the running state. `App` forwards that one state; each component's props narrow it to the slice it needs, so the form cannot read the outcome and the view cannot read `pageId`.

## Page ID lookup (`searchAction`)

`searchAction` resolves the submitted title through an injected `ResolvePageId`. `App` binds a resolver backed by `queryClient.fetchQuery` with the same options as the pre-submit lookup (`src/queries/pageId.ts`), so a submit reuses the cached page ID without another request; only a cold or stale entry triggers one lookup. Validation runs wiki URL → title → target text; only a valid query triggers the lookup. A 404 becomes a not-found error, any other failure becomes a generic lookup error, and a failed lookup never starts the revision stream (ADR-007).

## Title feedback (`PageTitleInput`)

Runs the same query while the user types for feedback only: a checking indicator, a not-found message without retry, and other failures with a retry button. The debounce, messages and retry UI stay local to the component (ADR-004, ADR-005). Current copy lives in `docs/implementation-notes.md`.

## Search action (`searchAction`)

Validates the form (wiki URL → title → target text), resolves the page ID, builds the revision options and returns one `SearchOutcomeState` assembled from the submitted query. Validation failures, lookup failures and search errors share the `error` outcome; a complete search with no match is `not-found`; `initial` is never returned.

## Revision stream (`fetchAllRevisions`)

An async generator that pages through the Action API and yields `{ rev, text }` items. The request and parser contracts are in `docs/implementation-notes.md`; the action stops at the first match (ADR-001).

## Rendering (`ResultView`)

`isPending` wins first; otherwise the view switches on `status` and renders `initial` as nothing, `error`, `not-found` or `found` inside a status region that stays mounted from the first render, so screen readers announce each result. The not-found copy belongs to the view.

## Invariants

- The page ID is resolved from the submitted title inside `searchAction`, so a title can never be paired with another title's ID (ADR-007).
- The search is linear and exits at the first match; sampling was removed on purpose (ADR-001).
- Revisions stream through a JSON parser, so a long history is never held in memory at once.
- Page IDs never change, so the shared query cache keeps them for one hour (ADR-004).
- `maxage` is 60s only for the first, newest batch of revisions and 600s otherwise, so recent edits stay visible (ADR-002).
- Downloading `pages-meta-history` dumps was rejected as too slow for an interactive search (ADR-003).

## Further reading

- `docs/implementation-notes.md` — cross-module implementation contracts.
- `docs/adr/` — architecture decision records.
- `docs/testing.md` — test conventions.
- `docs/functional-style.md` — code style.
