# Collecting a 1DevTool Performance Report

Please collect one report while 1DevTool is healthy and another when it becomes laggy. Comparing the two helps identify whether memory, CPU, processes, handles, or terminal resources grow over time.

## Before you begin

You need:

- macOS, or Windows 10/11
- Node.js 18 or newer
- `collect-1devtool-long-session-diagnostics.mjs` saved in your Downloads folder

Open macOS Terminal or Windows PowerShell outside 1DevTool and check Node.js:

```bash
node --version
```

The version must begin with `v18` or a higher number. If the command is not found, install a current Node.js release and reopen Terminal or PowerShell.

## Step 1: Capture a healthy baseline

Restart 1DevTool. Shortly after it opens and while it is working normally, run the appropriate commands.

macOS Terminal:

```bash
cd ~/Downloads
node collect-1devtool-long-session-diagnostics.mjs --label baseline
```

Windows PowerShell:

```powershell
cd $HOME\Downloads
node .\collect-1devtool-long-session-diagnostics.mjs --label baseline
```

Leave 1DevTool open while the collector runs. The capture normally takes two minutes.

## Step 2: Continue using 1DevTool

Use 1DevTool normally until the application becomes noticeably slower. Do not restart 1DevTool or the computer before collecting the second report if the system is still responsive enough to do so.

## Step 3: Capture the lagging state

Open macOS Terminal or Windows PowerShell outside 1DevTool and run:

macOS Terminal:

```bash
cd ~/Downloads
node collect-1devtool-long-session-diagnostics.mjs --label lagging
```

Windows PowerShell:

```powershell
cd $HOME\Downloads
node .\collect-1devtool-long-session-diagnostics.mjs --label lagging
```

If the computer is close to freezing, press `Ctrl+C`. The collector will package the samples it has already captured.

## Step 4: Send the reports

Two timestamped ZIP files will appear on your Desktop. Send both files to 1DevTool support:

- `1devtool-diagnostics-baseline-...zip`
- `1devtool-diagnostics-lagging-...zip`

If ZIP creation fails, send the matching report directory instead.

## Privacy

The report does not include terminal prompts or transcripts, project-file contents, process command lines, environment variables, usernames, hostnames, IP addresses, or project paths. You may open and inspect the report before sharing it.

## Troubleshooting

### `node` is not recognized or not found

Install Node.js 18 or newer, then close and reopen Terminal or PowerShell.

### The script says that the platform is unsupported

The customer collector supports only macOS and Windows.

### 1DevTool is not detected

Make sure 1DevTool is still open, then run the command again from the system Terminal or PowerShell—not from a terminal inside 1DevTool.

### The computer is too slow to wait two minutes

Press `Ctrl+C` once. A shorter partial report is still useful.

### The Desktop is unavailable

Choose another output directory:

```bash
node collect-1devtool-long-session-diagnostics.mjs --label lagging --output PATH
```

