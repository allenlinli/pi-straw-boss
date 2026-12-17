# Wrap mode verification

The first 20 cases in `tests/wrap-modes.test.ts` failed on `236db5ea` before implementation.
For example, pi had no `wrap` completions, the command reported an unknown verb, and the tool accepted `mode` with `backlog`.
The expanded suite exercises the registered handlers in the isolated test world, with the Ledger fixture and a temporary local work store.

| Requirement | Evidence | Result |
|---|---|---|
| §1 Entry and approval | Both destinations through both entries, Tab completion, native selection, busy turn, empty list, summary validation, manual and auto approval, unclaimed posts, Escape and abort | Pass |
| §2 Scope | Protected todo at #511, live child, pending reply, unimported claim, ticket reservation, carry, branch binding and changes during confirmation | Pass |
| §3 Save | Mixed batch across a linked checkout, original records and remapped links, crossing and cyclic dependencies, third write interrupted, changed rows, restart after commit and an invalid receipt | Pass |
| §4 Leave | Reopen the same session from its entries, compare the complete tasks and check that the store was never created. Refuse a partial save. | Pass |
| §5 Finish | One milestone without private task text, queue after commit, tower refusal and verified count on retry, close-only advice after acceptance | Pass |

## Reproduction

```sh
npm run check:fast
npm run test:one -- tests/wrap-modes.test.ts
npm run test:one -- tests/wrapup.test.ts tests/wrap-backlog.test.ts tests/pool-time-wrap.test.ts
```

The last command covers ordinary close, the waiting-only token contract, timed posts and the existing approval rules.
The integration gate separately checks real pi command registration and Ledger behavior in isolation, `npm run check`, `npm test` and the documentation site build.
