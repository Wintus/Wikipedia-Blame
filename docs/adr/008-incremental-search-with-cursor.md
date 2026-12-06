# ADR-008: Incremental search with a last-scanned revision cursor

## Status

Accepted (2026-12-05). Implemented (2026-12-06).

## Context

This ADR covers one of several related ideas: continuing the search after a match. The others are out of scope.

Today `searchAction` streams the article's revisions and stops at the first revision whose text contains the target. The `found` outcome carries a single revision ID, and there is no way to continue from that point. Continuing changes that: a long scan can fail after some matches were found, and the action must decide whether to keep those matches.

A naive continuation also has a semantic trap. Once the text appears, it usually stays in every following revision until it is removed, so "the next revision containing the text" can return a long run of nearly identical results. Boundary semantics—the first revision of each reappearance—was considered and deliberately deferred. This ADR keeps the literal continuation for now and isolates the predicate so it can change later without reshaping the state or the UI.

The page ID is resolved inside `searchAction` (ADR-006). Re-resolving it on every continuation would let a transient lookup failure discard the matches already found. The form is DOM-owned (ADR-007), so the cursor must not become a hidden input that mirrors React state.

## Decision

### Continuation is on demand

The first search still stops at the first match. A `Next occurrence` action continues from that point; there is no eager scan to the end and no background streaming. This keeps the first result fast on long histories and makes every extra request an explicit user action.

### The cursor is the last scanned revision

Each resumable outcome carries a cursor: the last revision the stream yielded, not merely the last match. The cursor makes a resume honest after an error, because revisions after the match may already have been scanned. When the scan stops at a match, the cursor equals that match.

### Matches accumulate in action state

Every match is kept in `matches`, in search order. The newest match is the last element; there is no separate revision ID. The list is held naively in `useActionState` state for now. URL state and `history.pushState` are deferred.

### Outcomes distinguish five situations

The state distinguishes `found` (a match, with a cursor), `exhausted` (no more matches, with a cursor), `interrupted` (a mid-scan failure that keeps the matches and cursor collected so far), `not-found` (the scanned range completed with no match), and `error` (validation or page ID lookup; no stream was scanned). `found` and `exhausted` always have at least one match. A continuation that reaches the end without a new match is `exhausted` when an earlier match exists, and `not-found` otherwise.

### A continuation says so, and is still validated

A submission is a continuation only when it marks itself: `Next` and `Resume` add `intent=continue`, while `Search` sends nothing. The action honors that intent only when the previous outcome has a page ID and a cursor and the submitted query is unchanged. Otherwise the submission is a fresh search: matches restart empty and the page ID is resolved from the submitted title.

The cursor itself is never submitted. The action reads it from the previous outcome, so the request carries intent, not resume state, and there is no submitted cursor to compare. `App` compares the live form with the searched query through the same pure function the action uses, so the pending UI also knows when an edited form has turned `Next` into a fresh search. A form that has been edited and then continued is treated as a new search, not as a continuation of the previous query.

### A continuation reuses the page ID

A validated continuation reuses the resolved page ID instead of repeating the lookup. The query equality check proves the title is the same, so the ID belongs to it. A continuation requires a numeric page ID; a resumable outcome without one is treated as a fresh search. A fresh search resolves the page ID through the existing query cache. This refines ADR-006: the ID is still derived from the title inside the action, but a continuation does not repeat the lookup.

### Resume from the cursor

A continuation passes the cursor to the revision stream as the inclusive start and keeps the end boundary. The cursor revision is re-yielded and skipped. `cursor + 1` is not used: MediaWiki's `rvstartid` resolves a revision ID to its timestamp and starts there, so it is an anchor into the article's history, not an offset. The exact request parameters and skip rules belong in the implementation notes.

### Stream failures keep partial results

A stream failure becomes `interrupted` with the matches and cursor collected so far. The UI shows a fixed summary and puts the raw error behind a disclosure. There is no automatic retry: the cursor makes a manual resume cheap, and hiding failures behind retries would make the search less predictable. Validation and page ID lookup failures remain `error`; they never produce partial results.

### The predicate stays replaceable

The predicate for this iteration is the literal "the text contains the target". It is isolated behind a named function or closure, so the deferred boundary semantics can replace it without changing the state contract, resume mechanics, or UI.

### UI

The result view lists the accumulated matches in search order and announces only the latest change; the list itself is not a live region, so a continuation does not re-announce the whole history. `found` offers `Next occurrence`. `interrupted` always shows the raw message behind a disclosure and offers `Resume` when a cursor exists. `exhausted` shows an end message and no button; `not-found` and `error` offer no continuation. A pending continuation keeps the list visible, while a pending fresh search replaces the card.

## Consequences

### Positive

- A user can walk multiple occurrences without rescanning from the start of the article.
- Partial results survive a mid-scan failure, and the resume point is explicit.
- A continuation does not repeat the page ID lookup, so a transient lookup failure cannot discard accumulated results.
- `matches` is the single source of truth, and the cursor describes what was actually scanned rather than what was matched.
- The state contract makes "no match", "no more matches", "interrupted", and "failed before searching" explicit.

### Negative

- Until boundary semantics are implemented, consecutive revisions while the text remains produce noisy results. This is the main reason for the end-to-end review.
- `matches` grows without bound. A cap or URL state can be added later.
- `rvstartid` is inclusive, so the cursor revision is yielded again and must be skipped.
- `rvstartid` requires the cursor revision to still exist in `revision` or `archive`; a fully deleted cursor cannot be resumed.
- Reusing the page ID means a page deleted or moved after the first search is not noticed until a fresh search.
- Continuing with an edited form is a fresh search; the card is replaced while it runs, and if it fails validation the previous list is lost.
- No automatic retry means a transient failure always requires a manual resume.

### Neutral

- The first search still stops at the first match; only the request boundary changed.
- The response cache is unchanged; a continuation starts a new stream from the cursor.
- The match list follows the search order, which is ascending or descending with the query.
- Exact UI copy can change without changing the state or API contract.

### Considered alternatives

- **Eager scan to the end in one request**: rejected. Long histories and content-heavy batches would delay the first result, and every extra match would be fetched whether or not the user asks for it.
- **Keep the async generator alive across clicks**: rejected. Action state cannot own a live stream cleanly, and a cursor is explicit, serializable, and survives a re-render.
- **Cursor = last match**: rejected. After an error, revisions between the last match and the failure would be re-scanned, and the cursor would not describe what was actually seen.
- **Submit the cursor through the form**: rejected. `useActionState` already holds the previous outcome, and a submitted cursor has to be compared with it; a mode flag plus a state-derived cursor removes that duplicated identity.
- **Hidden cursor input**: rejected. It mirrors state into the DOM and contradicts ADR-007.
- **Separate continuation action**: rejected. Two `useActionState` states would have to synchronize the form, the result, and pending state.
- **Always resolve the page ID**: rejected. A lookup failure on `Next` would turn into `error` and discard the accumulated matches.
- **Discard partial results on failure**: rejected. A long scan would lose all its work, and the cursor would be lost with it.
- **Automatic retry**: rejected for now. It hides failures and needs cancellation, timeout, and backoff design.
- **Boundary semantics now**: deferred. The discussion agreed with the semantics, but the behavior needs an end-to-end review before the predicate and state grow.
- **URL/history state now**: deferred. The matches are held in action state for this iteration.

## References

- [MediaWiki API: Revisions](https://www.mediawiki.org/wiki/API:Revisions) (`rvstartid`, `rvendid`, `rvcontinue`)
- [MediaWiki API help: prop=revisions](https://www.mediawiki.org/w/api.php?action=help&modules=query%2Brevisions) (parameter descriptions)
- [ADR-001: Removal of Revision Sampling in Favor of Linear Streaming Search](001-remove-sampling-for-linear-search.md)
- [ADR-006: Resolve the page ID inside `searchAction`](006-resolve-page-id-in-search-action.md)
- [ADR-007: DOM-owned form state and dispatch from `onSubmit`](007-dom-owned-form-state.md)
