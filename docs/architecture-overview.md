# Wikipedia Blame: Architecture Overview

How one search travels from the form to a revision ID. This document owns the system's boundaries and invariants; decisions live in `docs/adr/`, cross-module contracts in `docs/implementation-notes.md`, and local mechanics next to the code they describe.

## Flow

```mermaid
graph TD
	A[PageTitleInput] -->|pre-submit feedback| B[SearchForm]
	B -->|wiki URL, title, text| C[searchAction]
	F[App: useActionState] -->|intent + current form values| C
	C -->|resolvePageId| H[page ID query cache]
	C -->|page ID, cursor, order| D[fetchAllRevisions]
	D -->|rev and text| E[scan]
	E -->|first new match, end, or failure| C
	C -->|one SearchOutcomeState| F
	F -->|query| B
	F -->|outcome| G[ResultView]
	G -->|next or resume| F
```

1. `PageTitleInput` looks the article title up while the user types, for feedback only.
2. Submitting the form runs `searchAction`, which validates the query and resolves the page ID from the submitted title through the injected resolver (the same query cache).
3. The action streams revisions through `fetchAllRevisions` and asks `scan` for the first revision whose text contains the target. A continuation starts at the last-scanned cursor, skips what it has already seen and asks for the next new match (ADR-008).
4. The action returns a single `SearchOutcomeState`; `useActionState` stores it in the `SearchState` union and re-renders the form and `ResultView` from it. `Next occurrence` and `Resume` re-enter the same action with `intent=continue` and the current form values; the cursor comes from the stored outcome.

## Components

- `App` owns `useActionState`, the `QueryClient`, and the form ref used to build a continuation and to check whether the form still matches; it binds the cached page ID resolver passed to `searchAction`.
- `SearchForm` composes the wiki selector, the title input, the text field and the optional range and order controls into one form. It stays DOM-owned and exposes the form element for a continuation.
- `PageTitleInput` gives pre-submit feedback on the title.
- `ResultView` renders the outcome of the last search, the accumulated matches, and the next/resume actions.

## State

`SearchState` is `QueryState` (what the user asked for), `OutcomeState` (what the search produced, keyed by `status`) and the resolved `pageId`. `InitialState` is the `useActionState` initial value; `searchAction` returns `SearchOutcomeState`, which excludes it. `found` and `exhausted` carry the accumulated `matches` and the last-scanned `cursor`; `interrupted` carries whatever was collected before a mid-scan failure and may have no cursor; `not-found` and `error` carry no continuation. Validation and lookup failures carry `pageId: null`; a resolved search always carries the ID it used. `isPending` owns the running state, and `pendingKind` tells the view whether a fresh search or a continuation is running. `App` forwards that one state; each component's props narrow it to the slice it needs, so the form cannot read the outcome and the view cannot read `pageId`.

## Page ID lookup (`searchAction`)

`searchAction` resolves the submitted title through an injected `ResolvePageId`. `App` binds a resolver backed by `queryClient.fetchQuery` with the same options as the pre-submit lookup (`src/queries/pageId.ts`), so a submit reuses the cached page ID without another request; only a cold or stale entry triggers one lookup. Validation runs wiki URL → title → target text; only a valid query triggers the lookup. A 404 becomes a not-found error, any other failure becomes a generic lookup error, and a failed lookup never starts the revision stream (ADR-006).

## Title feedback (`PageTitleInput`)

Runs the same query while the user types for feedback only: a checking indicator, a not-found message without retry, and other failures with a retry button. The debounce, messages and retry UI stay local to the component (ADR-004, ADR-005). Current copy lives in `docs/implementation-notes.md`.

## Search action (`searchAction`)

Validates the form (wiki URL → title → target text), resolves the page ID, builds the revision options and returns one `SearchOutcomeState` assembled from the submitted query. A submission that marks itself `intent=continue` is honored only when the previous outcome has a page ID and a cursor and the query is unchanged (ADR-008); a continuation reuses the previous page ID and resumes at the stored cursor. Validation and lookup failures are `error`; a complete scan with no match is `not-found`; a mid-scan failure is `interrupted` with the matches and cursor collected so far. `initial` is never returned.

## Revision stream (`fetchAllRevisions`)

An async generator that pages through the Action API and yields `{ rev, text }` items. The request and parser contracts are in `docs/implementation-notes.md`; each request stops at the first new match, and a continuation passes the last-scanned cursor back as the start (ADR-001, ADR-008).

## Rendering (`ResultView`)

`isPending` wins first: a fresh search replaces the card, while a continuation keeps the previous list visible. `App` decides which by comparing the live form with the searched query, so a `Next` click on an edited form runs as a fresh search. Otherwise the view switches on `status`. `found` and `exhausted` render the accumulated matches as a static list with the query details; `found` offers `Next occurrence`. `interrupted` shows the list collected so far, a fixed summary, the raw error behind a disclosure, and `Resume search` when a cursor exists. `not-found` and `error` render a message. Only the summary lives in the status region, so following a match does not re-announce the whole history. The not-found copy belongs to the view.

## Invariants

- The page ID is resolved from the submitted title inside `searchAction`, so a title can never be paired with another title's ID (ADR-006). A validated continuation reuses that ID because its query equality check proves the title is unchanged (ADR-008).
- The search is linear and each request exits at the first new match; sampling was removed on purpose (ADR-001).
- A continuation resumes from the last revision the stream yielded, not the last match, so a failed scan does not rescan what it already saw (ADR-008).
- Revisions stream through a JSON parser, so a long history is never held in memory at once.
- Page IDs never change, so the shared query cache keeps them for one hour (ADR-004).
- `maxage` is 60s only for the first, newest batch of revisions and 600s otherwise, so recent edits stay visible (ADR-002).
- Downloading `pages-meta-history` dumps was rejected as too slow for an interactive search (ADR-003).

## Further reading

- `docs/implementation-notes.md` — cross-module implementation contracts.
- `docs/adr/` — architecture decision records.
- `docs/testing.md` — test conventions.
- `docs/functional-style.md` — code style.
