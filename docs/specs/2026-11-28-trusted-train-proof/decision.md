# Decision: trusted merge-train proof on the NUC

The train must send a `landed` notice only after the server verifies the merge on the configured integration branch.
The canonical nixos-config train stays on the NUC.
It must work for the private Forgejo repository even though the ordinary checkout uses an SSH alias and has no `origin`.
Upstream issue [#29](https://github.com/wayne930242/pi-straw-boss/issues/29) describes the isolated-SSH failure.

| Question | Answer | Basis | Status |
|---|---|---|---|
| Where does the train run? | On the NUC, with its existing canonical tower and integrator. | The boss chose “Keep the train on the NUC” on W3. | confirmed |
| Who selects the endpoint and the identity? | The Linux administrator, outside the checkout and outside user-owned Straw Boss settings. | A train shares the Pi user's UID; neither a Git config nor a user SSH alias is an administrator trust decision. | grounded |
| What identity is suitable? | An SSH identity scoped to reading that Forgejo repository; it grants no push, merge or deployment rights. | W3 names scoped read credentials; the current isolated proof uses SSH or HTTPS and no user credential helper. | confirmed |
| What is proven before `landed`? | The requested landed commit is an ancestor of the actual integration branch tip fetched by the server; ancestry alone is not evidence that an arbitrary squash contains the submitted car. | Current CarBook check; keep its mirrored-tip and ancestry checks. | grounded |
| What is authorized now? | Spec, upstream code and PR preparation in an isolated worktree, once the exact spec is approved. | W3 and the tower's source-worktree go; neither authorizes credential creation, host changes or deployment. | confirmed |
| What is needed for rollout? | Canonical owner acknowledgment, approval for the scoped credential and managed runtime configuration, and an authorized real car. | The first real test changes shared state; the owner acknowledgment was not received. | open (rollout only) |

This design follows the existing SSH and train proof rules: no raw secrets in source or logs, no user-controlled transport settings, no relaxed host-key verification, and a fresh-context review before shipping a change to the trust boundary.
