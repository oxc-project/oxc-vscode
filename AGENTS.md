# AGENTS.md

## Tests

- Run `pnpm run compile` once before any `pnpm run test:*`.
  - The extension is loaded from `out/main.js`, while `test:*` only compiles the tests into `out_test/`.
- Suites are defined in `.vscode-test.mjs` and selected with `TEST_SUITE`, e.g. `pnpm run test:format-save`.
- `vscode-test` downloads the latest stable VS Code on every run.
  - A new VS Code release can break CI without any change in this repository.
  - To bisect, run a suite against a specific version:

    ```sh
    TEST=true pnpm run compile
    TEST_SUITE=format-save-path npx vscode-test --code-version 1.146.0
    ```

  - CI runners are slower than a laptop.
    On macOS, `taskpolicy -b npx vscode-test ...` runs on efficiency cores and reproduces many CI-only timing failures.
- The extension test runner starts as soon as extensions are loaded, before the workbench is fully restored.
  - VS Code registers its own save participants (format on save, code actions on save, trim whitespace) only once the workbench reaches `LifecyclePhase.Restored`.
  - On a busy renderer (e.g. slow CI), Restored contributions are created one per 500 ms, so this can take seconds.
    See https://github.com/microsoft/vscode/issues/349541.
  - A save right after `activateExtension()` may skip them, so wait for the observable effect, as `waitForFormatOnSave()` in `tests/format-save/format_on_save_no_lint.spec.ts` does.
