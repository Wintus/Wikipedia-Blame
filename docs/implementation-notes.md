# Implementation Notes

Cross-module implementation contracts that are too detailed for `docs/architecture-overview.md` but shared by more than one module. Decisions and their rationale live in `docs/adr/`; local mechanics live next to the code they describe.

## Form submission (`SearchForm`)

`SearchForm` submits through `<form onSubmit>` only; it passes no `action` prop. The handler calls `preventDefault()`, builds `new FormData(e.currentTarget)`, and dispatches the action inside `startTransition`. This is the contract in [ADR-007](adr/007-dom-owned-form-state.md); the points below are the ones a change is most likely to break.

- The reset is skipped because the submit was prevented, not because of the transition. React's form-action plugin runs after `onSubmit`, sees `defaultPrevented`, and calls `startHostTransition` with a `null` action; `requestFormReset` is wired only to the non-null branch.
- The transition is still required: `useActionState` sets `isPending` only for a dispatch inside a transition. Dropping `startTransition` keeps the reset fix but loses the pending UI.
- The handler depends on `onSubmit` running before the form-action listener (plugin order: `SimpleEventPlugin` before `FormActionEventPlugin`). If that inverted, the action would dispatch twice and the form would reset again; the tests assert a single call.
- Form values are DOM-owned. `WikiSelector` takes `defaultWiki` and the order fieldset takes `state.order` as initial values only; neither is remounted or reseeded by a state change. `SearchForm`'s `wikiUrl` state is the one mirror, and it exists only to key `PageTitleInput`'s query. It is written on pick, not on render.
- A continuation uses the same form. `SearchForm` exposes the element through `formRef` and calls `onSearchStart` before a fresh search; `App` builds `new FormData(form)` and dispatches inside a transition. A continuation adds `intent=continue`; the cursor and matches stay in the action state.
- `useFormStatus` is out of contract. Nothing reads it, and the manual path does not keep it pending for the action's duration.

## Page ID resolution (`searchAction`)

`searchAction` takes a required `ResolvePageId = (wikiUrl, pageTitle) => Promise<number>`. `App` injects one backed by `queryClient.fetchQuery(pageIdQueryOptions(...))`, using the same options and therefore the same cache entry as the pre-submit lookup in `PageTitleInput` (`src/queries/pageId.ts`). When that lookup already succeeded and the entry is fresh (one-hour `staleTime`), the submit-time call returns the cached ID without another request; a cold or stale entry costs exactly one lookup before the revision stream starts.

- Validation runs wiki URL → page title → target text. The lookup runs only after all three pass, so a missing field never causes a request.
- A 404 from the lookup returns `Page not found.`; any other lookup failure returns `Error fetching page ID.`. Both are logged as `Page ID lookup failed:` and leave `pageId` as `null`.
- A failed lookup returns before `fetchAllRevisions` is called, so the revision stream only starts with a resolved page ID.
- Error states from validation or lookup carry `pageId: null`; once resolved, every outcome carries the resolved ID.
- A validated continuation reuses that ID instead of calling the resolver: the query equality check proves the title is unchanged, so a transient lookup failure cannot discard accumulated matches (ADR-008).

## Revision stream (`fetchAllRevisions`)

The search action consumes `fetchAllRevisions` as an async generator of `{ rev, text }` items. The contract covers how the generator pages through the Action API and what shape it reads from the JSON stream.

### Action API paging

- Request parameters: `action=query`, `prop=revisions`, `rvprop=ids|content`, `rvslots=main`, `rvlimit=max`, `formatversion=2`, `format=json` and `origin=*`.
- `rvdir` is `newer` for ascending order and `older` for descending.
- Optional bounds are sent as `rvstartid` and `rvendid`.
- The response's `continue.rvcontinue` token is sent back as `rvcontinue` on the next request. The cursor is cleared at the start of each request and set only when a continuation token arrives, so the loop ends when a response carries none. `batchcomplete` does not end paging: MediaWiki can return it alongside `continue`.

### Parser input shape

`decodeRevisions` (`src/services/revisionStream.ts`) pipes each response body through `@streamparser/json-whatwg` with two paths and `keepStack: false`:

- `$.continue.rvcontinue` emits the next cursor as a string.
- `$.query.pages.*.revisions.*` emits each revision object whole.

The kind of event is decided by the shape of the emitted value, not by `key`, because a revision element's `key` is its array index. `decodeRevisions` tags the emissions as `{ type: 'revision', rev, text }` or `{ type: 'cursor', token }`, and `fetchAllRevisions` folds them, so no parser detail reaches the caller.

`keepStack: false` is a performance requirement, not a tunable default: the WHATWG wrapper deep-clones `stack` and `parent` for every emission, so a retained stack re-clones the revisions parsed so far on each revision emission, which is quadratic in the batch size. Matched containers keep their children, so a revision still arrives complete. The rationale lives next to the option in `revisionStream.ts`.

A revision without `slots.main.content` (deleted or suppressed text) is skipped rather than thrown on; an empty string is content and is yielded.

Stopping the iteration early cancels the body stream, so a match found before the end of a batch also stops the download.

A failure inside the loop (request or parser) propagates out of the generator, which stays free of logging. `scan` stops at the first match, so a match found before the failure still wins; a failure before any match reaches `searchAction`, which logs it and returns the `interrupted` outcome. `fetchAllRevisions` is an async generator, so calling it cannot throw: every stream failure surfaces during iteration. The `try`/`catch` around the call is defensive and currently unreachable; validation and page-ID lookup are the only `error` paths.

## Cursor continuation (`searchAction`)

`Next occurrence` and `Resume search` dispatch the same `searchAction` with `intent=continue` added to the current form values. `App` reads the form through a ref rather than mirroring it into React state (ADR-007), compares the form query with the searched query through the shared `sameQuery`, and marks the pending kind as `next` only while they match. The cursor and matches come from the action state, not the form.

- Parsing: `startRevId` and `endRevId` share one strict parser: a positive decimal string that is a safe integer. An empty or malformed value is ignored and treated as absent.
- Validation: the intent is honored only when the previous outcome is `found`, `exhausted`, or `interrupted`, has a non-null page ID and cursor, and the whole query is unchanged (`wikiUrl.href`, `pageTitle`, `targetText`, `order`, `startRevId`, `endRevId`). Anything else is a fresh search: `matches` restarts empty and the page ID is resolved again. The client makes the same decision so the pending UI matches what the action will do; the action's check is the authority.
- A validated continuation reuses `prevState.pageId` and does not call the resolver; a resumable outcome without a page ID is treated as a fresh search.
- Resume parameters: `startRevId` is the cursor and `endRevId` is kept. `rvstartid` is inclusive, so the cursor revision is yielded again and skipped; every revision already in `matches` is skipped too.
- Results: a new match appends to `matches` and returns `found`, with the last-yielded revision as the cursor. Reaching the end returns `exhausted` when earlier matches exist and `not-found` otherwise, including a resumed zero-match interruption.
- A scan failure returns `interrupted` with the earlier matches and the last yielded revision, or the previous cursor when nothing was yielded. Validation and page-ID lookup stay `error`; a stream failure never does.

## Result view (`ResultView`)

- The status region holds only the summary for the latest change; the match list sits outside it, so a continuation does not re-announce the whole history.
- `found` offers `Next occurrence`; `interrupted` always shows the raw error behind a disclosure and offers `Resume search` only when `cursor != null`; `exhausted`, `not-found` and `error` offer no continuation.
- `pendingKind` distinguishes the pending behaviors: `search` replaces the card, while `next` keeps the list visible with an inline message. `App` chooses it by comparing the form with the searched query, so an edited form runs `search` even when the click came from `Next`.
- `App` drops a second continuation click with a synchronous ref that is released when `isPending` returns to false; the disabled attribute alone can miss a click that lands before the rerender. Only the end of the run releases it: a continuation dispatches directly, so a later Next click never submits the form.

### Known limits

- Every consecutive revision whose text still contains the target is reported until boundary semantics are defined (ADR-008).
- `matches` grows without bound.
- A fully deleted cursor cannot be resumed: the API rejects `rvstartid`, and each retry stays `interrupted`.
- A page deleted or moved after the first search is not noticed until a fresh search.
- Editing the form and then continuing is a fresh search; the pending card is replaced, and if that search fails validation the previous list is lost.
