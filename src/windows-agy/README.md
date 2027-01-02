# Windows AGY session helper

Adapted from the project's earlier AGY Switcher integration (upstream revision `bca7758`). See [Windows account switching](../../docs/providers/antigravity.md#windows-account-switching-in-the-fork) for setup.

Build with MinGW-w64 using `npm run build:windows-agy`. Run `pwsh -NoProfile -File src/windows-agy/tests/run.ps1` for the native suite. Its Windows Credential Manager integration test uses disposable names.

The helper only handles the unified Windows login. Session bytes stay in native memory and Windows Credential Manager. An unresolved rollback leaves `token-monitor:agy-unified:__backup__` in place and blocks further switches. Preserve it until the earlier sign-in has been recovered or a new sign-in verified. An empty backup represents no prior login.
