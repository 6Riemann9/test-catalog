# Contributing to `test-catalog`

Thank you for your interest in contributing!

## Local Verification

This repository has zero runtime dependencies and targets Node.js `>= 20` on Linux, macOS, and Windows.

```bash
npm test
npm run typecheck
npm run audit:self
npm run mutate:self
```

## Guidelines

1. Keep `bin/`, `scripts/`, and `resources/` free of external runtime dependencies.
2. Add or update tests under `tests/` for every bug fix or feature; use `rmTempDirSync` from `tests/helpers/fs-cleanup.mjs` for temporary directory cleanup to keep Windows CI reliable.
3. Ensure `npm run audit:self` (`--strict`) and `npm run typecheck` pass before opening a pull request.
