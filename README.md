# 1DevTool Performance Check

A dependency-free diagnostic collector for investigating 1DevTool becoming progressively laggy during long sessions. It supports macOS and Windows and requires Node.js 18 or newer.

The collector is diagnostic only. It does not change 1DevTool, terminate processes, or alter system settings. It writes only its own report directory and ZIP archive.

## What to send customers

For the simplest support flow, send the customer these two files:

- `collect-1devtool-long-session-diagnostics.mjs`
- [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md)

Ask for two reports: one healthy `baseline` capture shortly after starting 1DevTool and one `lagging` capture when the slowdown appears.

## Quick start

Open macOS Terminal or Windows PowerShell outside 1DevTool, then run:

```bash
node collect-1devtool-long-session-diagnostics.mjs --label baseline
```

When 1DevTool becomes laggy, run:

```bash
node collect-1devtool-long-session-diagnostics.mjs --label lagging
```

Each capture samples for two minutes and creates a timestamped ZIP on the Desktop. Press `Ctrl+C` if the machine is becoming unstable; the partial report will still be finalized.

The same commands are available after cloning this repository:

```bash
npm run baseline
npm run lagging
```

No `npm install` is needed because the collector has no package dependencies.

## Supported systems

- macOS with Node.js 18 or newer
- Windows 10 or 11 with Node.js 18 or newer and PowerShell

Administrator privileges are not required. Some protected process details may be unavailable under a standard account; the collector records best-effort errors and continues.

The macOS path has been smoke-tested. The Windows implementation uses standard PowerShell and CIM APIs, but it should be validated on a physical Windows machine before broad distribution.

## Report contents

The report includes bounded samples of:

- 1DevTool and terminal-descendant CPU and memory usage
- process, thread, handle, and file-descriptor trends
- system memory, swap or page-file pressure, and disk space
- macOS PTY and descriptor counts
- Windows application events
- counts and sizes for selected 1DevTool application-data groups

See [`docs/ANALYZING-REPORTS.md`](docs/ANALYZING-REPORTS.md) for the developer workflow.

## Privacy

Reports omit process command lines, terminal prompts and transcripts, environment variables, usernames, hostnames, IP addresses, project paths, and application-file contents. Home paths and common credential-shaped values are redacted from Windows event messages.

Users should still be allowed to inspect the generated directory or ZIP before sharing it.

## Options

```bash
node collect-1devtool-long-session-diagnostics.mjs --help
```

Useful options:

- `--duration SEC`: sampling duration, with `0` for one snapshot
- `--interval SEC`: interval from 2 to 300 seconds
- `--output DIR`: alternate report location
- `--no-archive`: retain only the report directory

## Validation

Run the dependency-free syntax check:

```bash
npm run check
```

Run a local one-snapshot smoke test:

```bash
npm run snapshot
```

