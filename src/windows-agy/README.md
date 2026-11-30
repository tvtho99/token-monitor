
# Windows AGY account switcher

The C core and its tests come from AGY Switcher revision `bca7758`. The fork uses its own metadata file and Windows Credential Manager namespace. Sign in to each account in Antigravity Desktop or agy, then select Save current session in Token Monitor to acknowledge ownership and save the active session. Its email must match a configured Token Monitor OAuth account. New snapshots use the email for display and leave the plan unspecified.

The executable speaks JSON on stdin/stdout. Snapshot bytes stay in native memory and Windows Credential Manager. The process guard checks agy and Antigravity executables at the standard per-user installation paths. Close those tools before switching, including any copies installed elsewhere.

A failed rollback preserves the `token-monitor:agy:__backup__` entry and blocks another switch. Preserve that entry until the previous session has been recovered or the intended account has been signed in again and verified. An empty entry records that the previous state had no active login.

From the worktree on Windows with MinGW-w64 available, run `pwsh -File src/windows-agy/tests/run.ps1`. The suite uses fake credentials and temporary metadata, with one Windows Credential Manager integration test scoped to disposable test names.
