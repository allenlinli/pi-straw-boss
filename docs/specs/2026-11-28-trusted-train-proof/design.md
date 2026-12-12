# Design: administrator-pinned train proof

## Approach

Keep the existing Git mirror and notice path.
Add an opt-in trust binding at the remote-selection boundary shared by car receipt and train open.

- Load one versioned `/run/straw-boss/train-proof.json` on Linux when the server starts.
  An entry names a project, canonical workspace checkout, app, base, SSH repository URL, known-hosts file, and client public-key file.
  The two public input files live beside the policy and are checked before use; they are never copied to the train workspace or proof mirror.
- Match a binding on either project name or canonical workspace checkout, then validate both plus the app and branch.
  The receipt uses the server-observed workspace and forwarded app.
  Open reads the tower workspace, validated manifest header, and receipts for that train before creating its worker; a repeated open does not recapture proof inputs.
- Carry a successfully bound endpoint with the train record at open.
  Both Git reads use the existing isolated transport, with strict SSH told which protected known-hosts and public identity files to use.
  The default remote path and notice state machine are unchanged.
- Check the branch tip and commit ancestry as before.
  For a pinned receipt, distinguish a definite missing commit from a Git failure; failure does not create a receipt.

Do not read the user's SSH alias: it is outside the administrator boundary and can change between proof reads.
Do not add a second proof implementation through the Forgejo API: that would change the ancestry contract and add a separate credential and redirect surface.
This design adds no executable policy hooks and does not authorize checkout, network, or branch changes by the train.

Verify at the car socket surface, the train open wrapper, the live OpenSSH transport in isolation, and confirmed coordinator delivery, as the [approved spec](spec.md) requires.
