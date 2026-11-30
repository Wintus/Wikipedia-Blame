# ADR-006: Resolve the page ID inside `searchAction`

## Status

Accepted

## Context

ADR-005 resolved the page ID in `PageTitleInput` and submitted it through a hidden `pageId` input. That query is keyed by the debounced title, so between typing a new title and the debounce firing, the cache still holds data for the previous title. A submit in that window could pair the new title with the old title's page ID.

An earlier guard closed the window by clearing the hidden value whenever the typed title differed from the debounced title. The guard kept the form correct, but it left two sources of truth: the component decided which page ID to submit, and the action trusted it without knowing which title it came from.

## Decision

Resolve the page ID from the submitted title inside `searchAction`:

- `searchAction` takes a required `ResolvePageId = (wikiUrl, pageTitle) => Promise<number>`.
- `App` binds a resolver backed by `queryClient.fetchQuery` with the same options as the pre-submit lookup (`src/queries/pageId.ts`), so a submit reuses the cached page ID without another request; only a cold or stale entry resolves over the network.
- Validation runs wiki URL → page title → target text. Only a valid query triggers the lookup.
- A 404 from the lookup is reported as not found; any other failure is reported as a generic lookup error. A failed lookup never reaches `fetchAllRevisions`.
- `PageTitleInput` keeps its query for pre-submit feedback only: a checking indicator, a not-found message without retry, and other failures with a retry button. It no longer renders a `pageId` field, and `searchAction` no longer reads one.

## Consequences

### Positive

- The action derives the page ID from the same title it searches, so no submission can pair a title with another title's ID; the debounce window disappears instead of being guarded.
- The stale-window guard and the hidden field are gone, leaving one source of truth for the lookup.
- The pre-submit lookup and the action share the query cache, so the submit-time lookup is usually a cache hit.
- Tests inject the resolver directly instead of fabricating a hidden form field.

### Negative

- A submit with a cold cache waits for the page ID lookup before streaming revisions; the button already shows `Searching...`.
- The action always needs a resolver; callers must supply one (`App` supplies the cached version).
- Pre-submit feedback is advisory: a title that has not finished checking is submitted and resolved by the action rather than blocked.

## References

- [ADR-004: Migration to TanStack Query](004-tanstack-query-migration.md)
- [ADR-005: Replace `useSuspenseQuery` with `useQuery` in `PageTitleInput`](005-use-query-in-page-title-input.md)
