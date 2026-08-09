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

Each capture samples for two minutes and writes a report to the Desktop. Press `Ctrl+C` if the machine is becoming unstable; the partial report will still be finalized.

The same commands are available after cloning this repository:

```bash
npm run baseline
npm run lagging
```

No `npm install` is needed because the collector has no package dependencies.

## Output files

By default, each run writes two items to the Desktop (or to `--output` if you set it):

| Item | Example name |
| --- | --- |
| Report directory | `1devtool-diagnostics-baseline-2026-08-09T12-34-56/` |
| ZIP archive of that directory | `1devtool-diagnostics-baseline-2026-08-09T12-34-56.zip` |

The ZIP is the file to share. Naming follows:

```text
1devtool-diagnostics-<label>-<timestamp>.zip
```

After a healthy and a lagging capture you should have two archives, for example:

- `1devtool-diagnostics-baseline-....zip`
- `1devtool-diagnostics-lagging-....zip`

Use `--no-archive` only if you need the report directory without a ZIP. In that case, zip the directory yourself before sending it.

## Send reports back to the team

1. Confirm both ZIP files are on the Desktop (or your chosen output folder).
2. If a ZIP is missing but the matching report directory exists, compress that directory into a `.zip` with the same name.
3. Send **both** the baseline and lagging ZIP files to the 1DevTool team (email, support ticket, or whatever channel they gave you).
4. You may open and inspect the ZIP or directory before sharing.

Do not send only one capture when both were requested; the comparison depends on having a healthy baseline and a lagging sample from the same machine.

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

