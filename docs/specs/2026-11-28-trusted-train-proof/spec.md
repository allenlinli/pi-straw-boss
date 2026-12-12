# Specification: administrator-pinned train proof

Status: approved
Approved at: 2026-11-28T21:30:03Z
Approved from: W4, “Approve scoped work” — implement, test, and prepare the upstream PR only; no live credentials, configuration, deployment, or merge. Approved proposal blob `b267b05ce7f864bb9cbaa12fe3e8b5ffff48bf38`.

## Behavior

- With no administrator policy, Straw Boss keeps the current remote selection and SSH behavior on all platforms.
- On Linux an administrator may opt in through a bounded, versioned policy at `/run/straw-boss/train-proof.json`.
  The server reads it at startup only from a regular root-owned file in a root-owned, non-writable-by-others path; symlinks and unsafe modes are rejected.
  A missing policy disables the feature; an invalid policy refuses proof instead of silently falling back.
- A policy entry binds one project, the canonical workspace checkout, the app, and its integration branch to one explicit credential-free `ssh://` repository URL.
  It selects an administrator-owned known-hosts file containing only the endpoint's pinned host key and an administrator-owned file containing only the client's public key.
  Both `ls-remote` and fetch pass these files directly to SSH, not copies in the train user's scratch directory.
  Both files and every path component must satisfy the same ownership and mode checks as the policy, and the administrator keeps them stable for the lifetime of the server.
  The policy holds no private key; SSH uses only the matching identity from the server's agent, and no user-owned certificate or supplementary trust source.
- With a matching policy, proof does not need `origin`, ignores checkout and user SSH configuration, and uses the pinned endpoint for both `received` deduplication and `landed` verification.
  This supports the real Forgejo service on the same physical NUC without permitting a loopback Git directory, user-owned alias, or dynamically supplied URL.
- Receipt and open use the server-observed workspace checkout, the forwarded car's app identity and the applicable integration branch.
  Both directions must match: a bound project from a different checkout or a bound checkout presented as a different project is refused.
  The app and branch must also match, and a pinned submodule app is refused.
  When a policy is active, missing workspace evidence does not fall back to a pane's current directory or a caller-supplied path or name.
  An observed project and checkout outside the policy keep the current behavior, including legacy unchecked receipts.
- A pinned car receives no receipt state or notice unless the proof check gives a definite result that the submitted head is not already on the branch.
  A policy, binding, transport, authentication or indeterminate check failure refuses the receipt; it does not admit the car unchecked.
  A proof failure at landing leaves no terminal state and sends no `landed` notice; a valid retry after recovery is still possible under the existing retry rules.
  The refusal identifies the policy or transport problem without including key material.
- The server still verifies the requested landed commit against the fresh remote tip and requires commit ancestry in its fresh mirror.
  Host-key checks remain strict; there are no interactive prompts, proxies, additional identities, user SSH config, or new protocol exemptions.
  Forgejo controls the read-only scope of the deploy key.

## Compatibility and limits

This opt-in is for the main checkout of a Linux single-repository app.
Submodule apps retain existing behavior in projects without a policy and are not supported by a pinned project's policy.
No changes to Git remotes, PR gates, train routing, who can merge, or who can deploy are part of the upstream patch.
Pi and its trains still share a UID: a train can reach the user's SSH agent and already has that user's process rights.
The new identity must therefore be safe to use with only read access even when a train can reach the agent.
This is not OS-level isolation for same-UID processes.

## Evidence and acceptance

See [decision.md](decision.md) and the existing [train proof contract](../2026-11-07-train-workers.md) for the trust boundary.
Run red-before-green regressions on the same CarBook paths used by the server for a checkout with no `origin`, both project/checkout mismatch directions, a wrong app or base, missing workspace evidence, an unsupported submodule, and a genuinely unrelated project.
With real OpenSSH in an isolated test, show that the correct pins work on the configured port and that a wrong host key or missing matching agent identity refuses, even with another authorized identity available.
Run an isolated receive, open, merge, and land sequence that gates on actual simulated broker delivery to the correct coordinator ID with the expected car and commit.
A queued reply is not delivery, a refused proof emits no terminal notice, and a valid retry produces the notice; retain the existing delivery wait, escalation and restart semantics without promising historical backfill.
Run the affected transport, car and notice tests, `npm run check`, and `npm test` on the exact source head, then obtain an independent security review.
On the NUC, after separate rollout approval, use the deployed runtime to verify a real authorized car merges into Forgejo `develop` and the coordinator gets the server's `landed` notice.
