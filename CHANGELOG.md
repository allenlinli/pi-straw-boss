# Changelog

## Unreleased

- Car slips accept an optional `changelog:` line per ticket. The manifest keeps each line as written.

- A train can now verify `landed` for a submodule without a checkout: if the app has no safe `origin`, the train records its safe URL from `.gitmodules` when it opens.

- `train check --slip` and car intake now name each missing required field. Cars received before this change keep their existing restart checks.
