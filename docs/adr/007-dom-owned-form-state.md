# ADR-007: DOM-owned form state and dispatch from `onSubmit`

## Status

Accepted

## Context

React 19 resets form fields when a function `action` completes. An uncontrolled `<select>` returns to the option whose `defaultSelected` was set at mount, and React does not move it when `defaultValue` changes. `WikiSelector` worked around the reset with `key={selectedWiki.href}`, so every pick remounted the element. Focus fell back to `<body>` after a keyboard user chose a site, and the selection lived in two places: `SearchForm`'s `wikiUrl` state and the DOM, kept in sync by remounting.

A controlled `value` does not avoid the reset: React 19 also resets a controlled `<select>` after an action and does not reapply an unchanged value ([facebook/react#30580](https://github.com/facebook/react/issues/30580); the fix, [facebook/react#35168](https://github.com/facebook/react/pull/35168), is still open). Both cases come from the reset, not from the select.

## Decision

1. `SearchForm` submits through `onSubmit` only. It no longer passes a function `action` to `<form>`.
2. The handler calls `preventDefault()`, builds `new FormData(e.currentTarget)` from the form, and dispatches the action inside `startTransition`: `startTransition(() => formAction(formData))`.
3. `WikiSelector` is uncontrolled: a `defaultWiki` prop feeds `defaultValue`, with no `key`. After mount the DOM owns the value.
4. The order fieldset drops `key={state.order}`. Like the textarea, its state is the initial value only; later state values do not remount or reseed it.
5. `SearchForm` keeps one piece of state, the `wikiUrl` mirror that feeds `PageTitleInput`'s query key. It is written on pick, not on render.

### Why the transition is kept

`preventDefault` alone stops the reset. React's form-action plugin runs after `onSubmit`, sees `nativeEvent.defaultPrevented`, and calls `startHostTransition` with a `null` action; `requestFormReset` is wired only to the non-null action branch. So the reset does not depend on the transition.

The transition is what keeps the pending UI. `useActionState` sets its pending flag only when the action is dispatched inside a transition. Dispatched bare, `isPending` stays false: the update suspends outside a transition, a concurrent root keeps the current UI and commits when the action resolves, so the result still lands but with no feedback. The wrapper is therefore required for `isPending`, not for the reset.

## Contract

The manual dispatch must preserve three behaviours:

1. `isPending` is `true` while the action runs; the submit button disables and shows `Searching...`, and `ResultView` shows its pending state.
2. The form stays on screen while the action runs; no Suspense fallback.
3. Re-renders do not overwrite the user's input or selection.

`useFormStatus` is out of contract. Nothing uses it, and the manual path does not keep it pending for the action's duration, because the plugin's own transition wraps a no-op.

## Consequences

### Positive

- Picking a wiki no longer remounts the select, so focus stays on it.
- The DOM owns the selection; there is no remount-based sync.
- Native validation still runs before `submit`, so `required` and `pattern` behave as before.
- One submit path, instead of a `form` action plus an `onSubmit` listener whose relative order matters.

### Negative

- The no-reset behaviour depends on the plugin-order detail that `onSubmit` runs before the form-action listener. If that order inverted, the submission would dispatch twice and the form would reset again. The tests assert a single action call, which catches the regression.
- A named submit button's `name`/`value` would no longer be added to the `FormData` automatically. No named submitter exists today; adding one means handling it in the handler.
- `useFormStatus` cannot be used as a pending indicator without revisiting this decision.
- Programmatically changing `defaultWiki` after mount does not move the select; only a user pick does. Code that needs to change the wiki after mount must handle it explicitly.

### Considered alternatives

- **Keep the key and restore focus after the remount**: rejected. The key still remounts the element, and restoring focus does not remove the remount.
- **Sync `option.defaultSelected` on change**: rejected. It mutates DOM defaults imperatively, keeps the reset semantics, and would be harder to remove later.
- **Go back to a controlled `<select>`**: rejected. It fails for the same reason today and contradicts the DOM-owned rule. [#35168](https://github.com/facebook/react/pull/35168) is not a removal condition for this ADR: merging it would make a controlled select hold its value, but restoring the native action would also restore the reset.
- **Dispatch the action bare, without `startTransition`**: rejected. It is safe for the reset but loses `isPending` and the pending UI.
- **Render hooks for the form parts**: rejected earlier; the form parts stay plain components.

## Removal condition

Remove the manual dispatch when React provides an explicit opt-out of the form reset for function actions. At that point `SearchForm` can pass `action` again, and `WikiSelector` and the order fieldset stay uncontrolled because the DOM already owns their values.

## References

- [facebook/react#30580: controlled select is reset after an action](https://github.com/facebook/react/issues/30580)
- [facebook/react#35168: open fix for the controlled select reset](https://github.com/facebook/react/pull/35168)
- [ADR-006: Resolve the page ID inside `searchAction`](006-resolve-page-id-in-search-action.md)
