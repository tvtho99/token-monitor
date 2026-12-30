# Windows AGY process guard helper

The native Windows helper supports Antigravity account switching through Orca. It accepts a single JSON command on stdin and writes a single JSON response on stdout:

- `stopBlockers`: scans running `agy` and `Antigravity` executables under the standard per-user installation paths (`%LOCALAPPDATA%\agy\bin` and `%LOCALAPPDATA%\Programs\Antigravity`). When `approvedBlockers` is omitted, it reports running processes so Token Monitor can ask for confirmation. When `approvedBlockers` is supplied, it verifies each process's PID, name, executable path, and start time before terminating only the approved processes and re-scanning.

The helper fails closed if `%LOCALAPPDATA%` cannot be resolved or if any process scan fails. It does not read or write Windows Credential Manager or any local account store; Orca owns account storage and switching.

From the worktree on Windows with MinGW-w64 available:

- Run native checks: `pwsh -NoProfile -File src/windows-agy/tests/run.ps1` (uses fake scan/stop callbacks and nonexistent install paths).
- Build the helper: `npm run build:windows-agy` (produces `build/windows-agy/TokenMonitor.AgySwitcher.exe`).
