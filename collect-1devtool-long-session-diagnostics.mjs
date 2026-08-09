#!/usr/bin/env node
/*
 * 1DevTool long-session diagnostic collector (macOS + Windows)
 *
 * Run this from the system Terminal / PowerShell, not from a terminal embedded
 * inside 1DevTool. It is intentionally read-only except for its own report
 * directory and optional zip archive.
 *
 * Recommended workflow:
 *   1. Soon after starting 1DevTool (healthy baseline):
 *        node collect-1devtool-long-session-diagnostics.mjs --label baseline
 *   2. When 1DevTool begins to lag:
 *        node collect-1devtool-long-session-diagnostics.mjs --label lagging
 *   3. Send both generated zip files to the 1DevTool developer.
 *
 * The default run samples for two minutes. Press Ctrl+C if the computer gets
 * worse; the collector will stop and package the samples it already captured.
 * Use --help for all options and the privacy contract.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const SCRIPT_VERSION = 1
const DEFAULT_DURATION_SECONDS = 120
const DEFAULT_INTERVAL_SECONDS = 10
const COMMAND_OUTPUT_LIMIT = 24 * 1024 * 1024
const MAX_APP_TREE_PIDS_FOR_LSOF = 120
const MAX_METADATA_FILES = 100_000
const METADATA_SCAN_BUDGET_MS = 5_000

const HELP = `
1DevTool long-session diagnostic collector

Requires Node.js 18 or newer. Supported systems: macOS and Windows.

Usage:
  node collect-1devtool-long-session-diagnostics.mjs [options]

Options:
  --label NAME       Report label, normally "baseline" or "lagging"
                     (default: lagging)
  --duration SEC     Sampling duration, 0 for one snapshot (default: 120)
  --interval SEC     Seconds between samples, from 2 to 300 (default: 10)
  --output DIR       Parent directory for the report (default: Desktop)
  --no-archive       Leave only the report directory; do not create a zip
  --help             Show this help

Recommended collection:
  1. Open macOS Terminal or Windows PowerShell outside 1DevTool.
  2. Capture one healthy baseline soon after app startup:
       node collect-1devtool-long-session-diagnostics.mjs --label baseline
  3. Capture again as soon as the app becomes noticeably laggy:
       node collect-1devtool-long-session-diagnostics.mjs --label lagging
  4. Send both zip files to the developer. If the machine is close to freezing,
     press Ctrl+C; the partial report will still be finalized.

Privacy:
  The report includes OS/version facts, process IDs/names/roles, CPU, memory,
  thread/handle or file-descriptor counts, system memory/swap/disk pressure,
  report-file sizes, and recent Windows app-event messages. It does NOT write
  process command lines, prompts/transcripts, environment variables, usernames,
  hostnames, IP addresses, project paths, or application-file contents. Home
  paths and common credential-shaped values are redacted from event messages.
`

const collectorErrors = []
let interrupted = false

function fail(message) {
  process.stderr.write(`Error: ${message}\n`)
  process.exitCode = 1
}

function finiteNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function parseArguments(argv) {
  const desktop = path.join(os.homedir(), 'Desktop')
  const options = {
    label: 'lagging',
    durationSeconds: DEFAULT_DURATION_SECONDS,
    intervalSeconds: DEFAULT_INTERVAL_SECONDS,
    outputParent: fs.existsSync(desktop) ? desktop : process.cwd(),
    archive: true,
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      options.help = true
      continue
    }
    if (argument === '--no-archive') {
      options.archive = false
      continue
    }
    const next = argv[index + 1]
    if (argument === '--label' || argument === '--duration' || argument === '--interval' || argument === '--output') {
      if (next === undefined) throw new Error(`${argument} requires a value`)
      index += 1
      if (argument === '--label') options.label = next
      if (argument === '--duration') options.durationSeconds = finiteNumber(next, Number.NaN)
      if (argument === '--interval') options.intervalSeconds = finiteNumber(next, Number.NaN)
      if (argument === '--output') options.outputParent = path.resolve(next)
      continue
    }
    throw new Error(`unknown option: ${argument}`)
  }

  if (!Number.isFinite(options.durationSeconds) || options.durationSeconds < 0 || options.durationSeconds > 3600) {
    throw new Error('--duration must be from 0 to 3600 seconds')
  }
  if (!Number.isFinite(options.intervalSeconds) || options.intervalSeconds < 2 || options.intervalSeconds > 300) {
    throw new Error('--interval must be from 2 to 300 seconds')
  }
  options.label = options.label.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'capture'
  return options
}

function recordCommandError(label, result) {
  const reason = result.error?.message
    || (result.signal ? `signal ${result.signal}` : `exit ${String(result.status)}`)
  collectorErrors.push(`${new Date().toISOString()} ${label}: ${reason}`)
}

function runCommand(label, command, args, timeoutMs = 8_000) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: COMMAND_OUTPUT_LIMIT,
    windowsHide: true,
  })
  if (result.error || result.status !== 0) {
    recordCommandError(label, result)
    return ''
  }
  return result.stdout || ''
}

let cachedPowerShellExecutable

function firstAvailableCommand(candidates) {
  if (cachedPowerShellExecutable !== undefined) return cachedPowerShellExecutable
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    })
    if (!result.error && result.status === 0) {
      cachedPowerShellExecutable = candidate
      return candidate
    }
  }
  cachedPowerShellExecutable = null
  return null
}

function runPowerShell(label, source, timeoutMs = 12_000) {
  const executable = firstAvailableCommand(['powershell.exe', 'pwsh.exe', 'pwsh'])
  if (!executable) {
    collectorErrors.push(`${new Date().toISOString()} ${label}: PowerShell was not found`)
    return ''
  }
  return runCommand(
    label,
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', source],
    timeoutMs,
  )
}

function safeJsonParse(text, fallback, label) {
  if (!text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch (error) {
    collectorErrors.push(`${new Date().toISOString()} ${label}: invalid JSON (${error.message})`)
    return fallback
  }
}

function safeProcessName(value) {
  const name = String(value || 'unknown').replace(/[^A-Za-z0-9_.+ -]/g, '').trim()
  return name.slice(0, 80) || 'unknown'
}

function commandName(command) {
  const quoted = command.match(/^"([^"]+)"/)
  const first = quoted?.[1] || command.trim().split(/\s+/)[0] || 'unknown'
  return safeProcessName(path.basename(first.replace(/\\ /g, ' ')))
}

function classifyRole(command, name, isRoot) {
  const lower = String(command || '').toLowerCase()
  if (lower.includes('--type=gpu-process')) return 'gpu'
  if (lower.includes('--type=renderer') && (lower.includes('--guest-instance-id=') || lower.includes('--webview-tag'))) return 'webview-renderer'
  if (lower.includes('--type=renderer')) return 'renderer'
  if (lower.includes('pty-host') || lower.includes('1devtool pty host')) return 'pty-utility-host'
  if (lower.includes('network.mojom.networkservice') || lower.includes('--type=network-service')) return 'network-service'
  if (lower.includes('audio.mojom.audioservice') || lower.includes('--type=audio-service')) return 'audio-service'
  if (lower.includes('--type=utility') && lower.includes('node.mojom.nodeservice')) return 'node-utility'
  if (lower.includes('--type=utility')) return 'utility'
  if (lower.includes('crashpad-handler')) return 'crash-reporter'
  if (isRoot) return 'main'
  return `terminal-child:${safeProcessName(name)}`
}

function expandDescendants(allProcesses, directRootIds) {
  const selected = new Set(directRootIds)
  let changed = true
  while (changed) {
    changed = false
    for (const item of allProcesses) {
      if (!selected.has(item.pid) && selected.has(item.ppid)) {
        selected.add(item.pid)
        changed = true
      }
    }
  }
  return selected
}

function isMacAppRoot(item) {
  if (item.pid === process.pid) return false
  const command = item.command.trim()
  const packaged = command.match(/^.+\/1DevTool\.app\/Contents\/MacOS\/1DevTool(?:\s+(.*))?$/i)
  if (packaged) {
    const trailing = packaged[1]?.trim() || ''
    // ELECTRON_RUN_AS_NODE helpers reuse the app executable followed by a JS
    // file. They are descendants, not additional desktop app instances.
    return !trailing || trailing.startsWith('--')
  }
  const lower = command.toLowerCase()
  if (!lower.includes('/node_modules/electron/dist/electron.app/contents/macos/electron')) return false
  if (!lower.includes('1devtool-desktop')) return false
  const executableEnd = lower.indexOf('/contents/macos/electron') + '/contents/macos/electron'.length
  const trailing = command.slice(executableEnd).trim()
  return trailing === '.' || (!/\.(?:c|m)?js(?:\s|$)/i.test(trailing) && !trailing.includes('/dist/main/'))
}

function isWindowsAppRoot(item) {
  if (item.pid === process.pid || !/^1devtool(?:\.exe)?$/i.test(item.name)) return false
  const command = item.command || ''
  if (/--type=|\.(?:c|m)?js(?:\s|$)|app\.asar/i.test(command)) return false
  return true
}

function parseElapsedSeconds(value) {
  const parts = String(value || '').split('-')
  const days = parts.length > 1 ? finiteNumber(parts.shift(), 0) : 0
  const time = parts[0]?.split(':').map((part) => finiteNumber(part, 0)) ?? []
  let seconds = days * 86400
  if (time.length === 3) seconds += time[0] * 3600 + time[1] * 60 + time[2]
  else if (time.length === 2) seconds += time[0] * 60 + time[1]
  else if (time.length === 1) seconds += time[0]
  return seconds
}

function collectMacProcesses() {
  const output = runCommand(
    'macOS process table',
    '/bin/ps',
    ['-axo', 'pid=,ppid=,%cpu=,rss=,etime=,state=,command='],
    8_000,
  )
  const all = []
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)
    if (!match) continue
    const command = match[7]
    all.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cpuPercent: finiteNumber(match[3], 0),
      rssBytes: finiteNumber(match[4], 0) * 1024,
      privateBytes: null,
      elapsedSeconds: parseElapsedSeconds(match[5]),
      state: match[6],
      name: commandName(command),
      command,
      handles: null,
      threads: null,
      cpuSeconds: null,
      startIso: null,
      executablePath: null,
      fileVersion: null,
    })
  }

  const roots = new Set(all.filter(isMacAppRoot).map((item) => item.pid))
  const tree = expandDescendants(all, roots)
  const app = all.filter((item) => tree.has(item.pid)).map((item) => ({
    ...item,
    role: classifyRole(item.command, item.name, roots.has(item.pid)),
  }))
  return { all, app, roots }
}

const WINDOWS_PROCESS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$live = @{}
Get-Process | ForEach-Object { $live[[int]$_.Id] = $_ }
$rows = @(Get-CimInstance Win32_Process | ForEach-Object {
  $c = $_
  $p = $live[[int]$c.ProcessId]
  if ($null -ne $p) {
    $started = $null
    $version = $null
    try { $started = $p.StartTime.ToUniversalTime().ToString('o') } catch {}
    if ($c.Name -match '^1DevTool(\.exe)?$') {
      try { $version = $p.MainModule.FileVersionInfo.ProductVersion } catch {}
    }
    [pscustomobject]@{
      pid = [int]$c.ProcessId
      ppid = [int]$c.ParentProcessId
      name = [string]$c.Name
      commandLine = [string]$c.CommandLine
      executablePath = [string]$c.ExecutablePath
      cpuSeconds = if ($null -ne $p.CPU) { [double]$p.CPU } else { $null }
      rssBytes = [double]$p.WorkingSet64
      privateBytes = [double]$p.PrivateMemorySize64
      handles = [int]$p.HandleCount
      threads = [int]$p.Threads.Count
      startIso = $started
      fileVersion = $version
    }
  }
})
$osInfo = Get-CimInstance Win32_OperatingSystem
$pageFiles = @(Get-CimInstance Win32_PageFileUsage)
$pageCurrentMb = 0
$pagePeakMb = 0
$pageAllocatedMb = 0
foreach ($page in $pageFiles) {
  $pageCurrentMb += [double]$page.CurrentUsage
  $pagePeakMb += [double]$page.PeakUsage
  $pageAllocatedMb += [double]$page.AllocatedBaseSize
}
$drive = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $env:SystemDrive + "'")
[pscustomobject]@{
  processes = $rows
  system = [pscustomobject]@{
    totalPhysicalBytes = [double]$osInfo.TotalVisibleMemorySize * 1024
    freePhysicalBytes = [double]$osInfo.FreePhysicalMemory * 1024
    totalVirtualBytes = [double]$osInfo.TotalVirtualMemorySize * 1024
    freeVirtualBytes = [double]$osInfo.FreeVirtualMemory * 1024
    pageFileCurrentBytes = $pageCurrentMb * 1MB
    pageFilePeakBytes = $pagePeakMb * 1MB
    pageFileAllocatedBytes = $pageAllocatedMb * 1MB
    systemDriveFreeBytes = if ($null -ne $drive) { [double]$drive.FreeSpace } else { $null }
    systemDriveTotalBytes = if ($null -ne $drive) { [double]$drive.Size } else { $null }
  }
} | ConvertTo-Json -Compress -Depth 5
`

const previousWindowsCpu = new Map()

function collectWindowsProcesses(sampledAtMs) {
  const parsed = safeJsonParse(
    runPowerShell('Windows process and memory table', WINDOWS_PROCESS_SCRIPT, 18_000),
    { processes: [], system: {} },
    'Windows process table',
  )
  const rawRows = Array.isArray(parsed.processes) ? parsed.processes : parsed.processes ? [parsed.processes] : []
  const all = rawRows.map((row) => {
    const pid = finiteNumber(row.pid, 0)
    const cpuSeconds = row.cpuSeconds === null ? null : finiteNumber(row.cpuSeconds, null)
    const cpuKey = `${pid}:${row.startIso || ''}`
    const previous = previousWindowsCpu.get(cpuKey)
    let cpuPercent = null
    if (previous && cpuSeconds !== null && cpuSeconds >= previous.cpuSeconds && sampledAtMs > previous.sampledAtMs) {
      cpuPercent = ((cpuSeconds - previous.cpuSeconds) * 100_000) / (sampledAtMs - previous.sampledAtMs)
    }
    if (cpuSeconds !== null) previousWindowsCpu.set(cpuKey, { cpuSeconds, sampledAtMs })
    return {
      pid,
      ppid: finiteNumber(row.ppid, 0),
      cpuPercent,
      rssBytes: finiteNumber(row.rssBytes, 0),
      privateBytes: finiteNumber(row.privateBytes, 0),
      elapsedSeconds: row.startIso ? Math.max(0, (sampledAtMs - Date.parse(row.startIso)) / 1000) : null,
      state: null,
      name: safeProcessName(row.name),
      command: String(row.commandLine || ''),
      handles: finiteNumber(row.handles, 0),
      threads: finiteNumber(row.threads, 0),
      cpuSeconds,
      startIso: row.startIso || null,
      executablePath: row.executablePath || null,
      fileVersion: row.fileVersion || null,
    }
  })
  const roots = new Set(all.filter(isWindowsAppRoot).map((item) => item.pid))
  const tree = expandDescendants(all, roots)
  const app = all.filter((item) => tree.has(item.pid)).map((item) => ({
    ...item,
    role: classifyRole(item.command, item.name, roots.has(item.pid)),
  }))
  return { all, app, roots, system: parsed.system || {} }
}

function stripPrivateProcessFields(item) {
  const { command: _command, executablePath: _executablePath, fileVersion: _fileVersion, ...safe } = item
  return safe
}

function extractMacAppVersion(processes) {
  for (const item of processes) {
    const match = item.command.match(/^(.+\/1DevTool\.app)\/Contents\/MacOS\/1DevTool(?:\s|$)/i)
    if (!match) continue
    const plist = path.join(match[1], 'Contents', 'Info.plist')
    const version = runCommand(
      'macOS 1DevTool version',
      '/usr/bin/plutil',
      ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist],
      3_000,
    ).trim()
    if (version) return version.slice(0, 80)
  }
  return null
}

function parseVmStat(output) {
  const pageSize = finiteNumber(output.match(/page size of (\d+) bytes/)?.[1], 4096)
  const pages = (label) => finiteNumber(output.match(new RegExp(`^${label}:\\s+(\\d+)\\.?`, 'm'))?.[1], 0)
  const usedPages = pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')
  return {
    pageSize,
    availableMemoryBytes: usedPages > 0 ? Math.max(0, os.totalmem() - usedPages * pageSize) : os.freemem(),
    compressedBytes: pages('Pages occupied by compressor') * pageSize,
    pageins: pages('Pageins'),
    pageouts: pages('Pageouts'),
    swapins: pages('Swapins'),
    swapouts: pages('Swapouts'),
  }
}

function collectMacSystem() {
  const vm = parseVmStat(runCommand('macOS vm_stat', '/usr/bin/vm_stat', [], 4_000))
  const swapText = runCommand('macOS swap usage', '/usr/sbin/sysctl', ['-n', 'vm.swapusage'], 3_000)
  const swapUsedMb = finiteNumber(swapText.match(/used\s*=\s*([\d.]+)M/i)?.[1], 0)
  const swapTotalMb = finiteNumber(swapText.match(/total\s*=\s*([\d.]+)M/i)?.[1], 0)
  const ptmxMax = finiteNumber(runCommand('macOS PTY maximum', '/usr/sbin/sysctl', ['-n', 'kern.tty.ptmx_max'], 3_000).trim(), null)
  const openFiles = finiteNumber(runCommand('macOS open file count', '/usr/sbin/sysctl', ['-n', 'kern.num_files'], 3_000).trim(), null)
  const maxFiles = finiteNumber(runCommand('macOS max file count', '/usr/sbin/sysctl', ['-n', 'kern.maxfiles'], 3_000).trim(), null)
  const diskLine = runCommand('macOS home disk space', '/bin/df', ['-k', os.homedir()], 4_000).trim().split('\n').at(-1) || ''
  const diskFields = diskLine.split(/\s+/)
  return {
    ...vm,
    swapUsedBytes: swapUsedMb * 1024 * 1024,
    swapTotalBytes: swapTotalMb * 1024 * 1024,
    ptmxMax,
    openFiles,
    maxFiles,
    homeDiskTotalBytes: diskFields.length >= 4 ? finiteNumber(diskFields[1], 0) * 1024 : null,
    homeDiskFreeBytes: diskFields.length >= 4 ? finiteNumber(diskFields[3], 0) * 1024 : null,
  }
}

function collectMacDescriptors(appProcesses) {
  // Terminal children own their own ordinary fds. The leak fixed in R24/R29
  // lived in Electron's PTY utility host, so inspect Electron-owned roles and
  // report terminal children separately through the process trend.
  const pids = appProcesses
    .filter((item) => !item.role.startsWith('terminal-child:'))
    .map((item) => item.pid)
    .filter((pid) => Number.isInteger(pid) && pid > 0)
  if (pids.length === 0) return null
  if (pids.length > MAX_APP_TREE_PIDS_FOR_LSOF) {
    collectorErrors.push(`${new Date().toISOString()} descriptor scan: app tree has ${pids.length} processes; inspecting first ${MAX_APP_TREE_PIDS_FOR_LSOF}`)
  }
  const inspected = pids.slice(0, MAX_APP_TREE_PIDS_FOR_LSOF)
  const output = runCommand(
    'macOS 1DevTool descriptor table',
    '/usr/sbin/lsof',
    ['-nP', '-p', inspected.join(',')],
    15_000,
  )
  const byPid = new Map()
  for (const pid of inspected) byPid.set(pid, { total: 0, ptmx: 0, revoked: 0, kqueue: 0, sockets: 0 })
  for (const line of output.split('\n').slice(1)) {
    const match = line.match(/^\S+\s+(\d+)\s+/)
    if (!match) continue
    const pid = Number(match[1])
    const counts = byPid.get(pid)
    if (!counts) continue
    counts.total += 1
    if (/\/dev\/ptmx(?:\s|$)/.test(line)) counts.ptmx += 1
    if (line.includes('(revoked)')) counts.revoked += 1
    if (/\sKQUEUE\s/.test(line)) counts.kqueue += 1
    if (/\s(?:IPv4|IPv6|unix)\s/i.test(line)) counts.sockets += 1
  }
  const totals = { total: 0, ptmx: 0, revoked: 0, kqueue: 0, sockets: 0 }
  for (const counts of byPid.values()) {
    for (const key of Object.keys(totals)) totals[key] += counts[key]
  }
  const machinePtmxOutput = runCommand('macOS machine PTY usage', '/usr/sbin/lsof', ['-nP', '/dev/ptmx'], 10_000)
  totals.machinePtmx = Math.max(0, machinePtmxOutput.trim().split('\n').filter(Boolean).length - 1)
  totals.processesInspected = inspected.length
  totals.processesSkipped = Math.max(0, pids.length - inspected.length)
  const processByPid = new Map(appProcesses.map((item) => [item.pid, item]))
  totals.byProcess = [...byPid.entries()].map(([pid, counts]) => ({
    pid,
    name: safeProcessName(processByPid.get(pid)?.name),
    role: processByPid.get(pid)?.role || 'unknown',
    ...counts,
  }))
  return totals
}

function topProcesses(all, key, limit = 15) {
  return [...all]
    .filter((item) => Number.isFinite(item[key]))
    .sort((left, right) => right[key] - left[key])
    .slice(0, limit)
    .map((item) => ({
      pid: item.pid,
      name: safeProcessName(item.name),
      cpuPercent: item.cpuPercent,
      rssBytes: item.rssBytes,
      privateBytes: item.privateBytes,
      handles: item.handles,
      threads: item.threads,
    }))
}

function sum(items, key) {
  return items.reduce((total, item) => total + (Number.isFinite(item[key]) ? item[key] : 0), 0)
}

function buildSample(index, sampledAtMs, processResult, system, descriptors) {
  const app = processResult.app
  const owned = app.filter((item) => !item.role.startsWith('terminal-child:'))
  const terminalChildren = app.filter((item) => item.role.startsWith('terminal-child:'))
  const descriptorsByPid = new Map((descriptors?.byProcess || []).map((item) => [item.pid, item]))
  return {
    index,
    sampledAt: new Date(sampledAtMs).toISOString(),
    system: {
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      availableMemoryBytes: finiteNumber(system.availableMemoryBytes ?? system.freePhysicalBytes, os.freemem()),
      swapUsedBytes: finiteNumber(system.swapUsedBytes ?? system.pageFileCurrentBytes, 0),
      swapTotalBytes: finiteNumber(system.swapTotalBytes ?? system.pageFileAllocatedBytes, 0),
      pageFilePeakBytes: finiteNumber(system.pageFilePeakBytes, null),
      loadAverage1m: process.platform === 'win32' ? null : os.loadavg()[0],
      cpuCores: os.cpus().length,
      uptimeSeconds: os.uptime(),
      compressedBytes: finiteNumber(system.compressedBytes, null),
      pageins: finiteNumber(system.pageins, null),
      pageouts: finiteNumber(system.pageouts, null),
      swapins: finiteNumber(system.swapins, null),
      swapouts: finiteNumber(system.swapouts, null),
      ptmxMax: finiteNumber(system.ptmxMax, null),
      openFiles: finiteNumber(system.openFiles, null),
      maxFiles: finiteNumber(system.maxFiles, null),
      diskFreeBytes: finiteNumber(system.homeDiskFreeBytes ?? system.systemDriveFreeBytes, null),
      diskTotalBytes: finiteNumber(system.homeDiskTotalBytes ?? system.systemDriveTotalBytes, null),
      systemHandleCount: process.platform === 'win32' ? sum(processResult.all, 'handles') : null,
    },
    app: {
      detected: owned.length > 0,
      instanceCount: processResult.roots.size,
      processCount: owned.length,
      treeProcessCount: app.length,
      terminalChildCount: terminalChildren.length,
      rssBytes: sum(owned, 'rssBytes'),
      treeRssBytes: sum(app, 'rssBytes'),
      terminalChildRssBytes: sum(terminalChildren, 'rssBytes'),
      privateBytes: process.platform === 'win32' ? sum(owned, 'privateBytes') : null,
      treePrivateBytes: process.platform === 'win32' ? sum(app, 'privateBytes') : null,
      cpuPercent: sum(owned, 'cpuPercent'),
      treeCpuPercent: sum(app, 'cpuPercent'),
      handleCount: process.platform === 'win32' ? sum(owned, 'handles') : descriptors?.total ?? null,
      threadCount: process.platform === 'win32' ? sum(owned, 'threads') : null,
      descriptors,
      processes: app.map((item) => {
        const descriptor = descriptorsByPid.get(item.pid)
        return {
          ...stripPrivateProcessFields(item),
          descriptorTotal: descriptor?.total ?? null,
          descriptorPtmx: descriptor?.ptmx ?? null,
          descriptorRevoked: descriptor?.revoked ?? null,
          descriptorKqueue: descriptor?.kqueue ?? null,
          descriptorSockets: descriptor?.sockets ?? null,
        }
      }),
    },
    topByMemory: topProcesses(processResult.all, 'rssBytes'),
    topByCpu: topProcesses(processResult.all, 'cpuPercent'),
  }
}

function csv(value) {
  if (value === null || value === undefined) return ''
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function appendCsvRows(filePath, headers, rows) {
  const exists = fs.existsSync(filePath)
  const lines = []
  if (!exists) lines.push(headers.map(csv).join(','))
  for (const row of rows) lines.push(headers.map((header) => csv(row[header])).join(','))
  if (lines.length > 0) fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
}

function writeSample(reportDir, sample) {
  fs.appendFileSync(path.join(reportDir, 'samples.jsonl'), `${JSON.stringify(sample)}\n`, 'utf8')
  appendCsvRows(
    path.join(reportDir, 'app-processes.csv'),
    [
      'sample', 'sampledAt', 'pid', 'ppid', 'name', 'role', 'cpuPercent', 'rssBytes',
      'privateBytes', 'handles', 'threads', 'descriptorTotal', 'descriptorPtmx',
      'descriptorRevoked', 'descriptorKqueue', 'descriptorSockets', 'elapsedSeconds', 'state',
    ],
    sample.app.processes.map((item) => ({ sample: sample.index, sampledAt: sample.sampledAt, ...item })),
  )
  const topRows = []
  for (const item of sample.topByMemory) topRows.push({ sample: sample.index, sampledAt: sample.sampledAt, ranking: 'memory', ...item })
  for (const item of sample.topByCpu) topRows.push({ sample: sample.index, sampledAt: sample.sampledAt, ranking: 'cpu', ...item })
  appendCsvRows(
    path.join(reportDir, 'system-top-processes.csv'),
    ['sample', 'sampledAt', 'ranking', 'pid', 'name', 'cpuPercent', 'rssBytes', 'privateBytes', 'handles', 'threads'],
    topRows,
  )
}

function formatBytes(value) {
  if (!Number.isFinite(value)) return 'unknown'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let amount = Math.abs(value)
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  const signed = value < 0 ? -amount : amount
  return `${signed.toFixed(unit >= 3 ? 2 : 1)} ${units[unit]}`
}

function formatCountDelta(first, last) {
  if (!Number.isFinite(first) || !Number.isFinite(last)) return 'unknown'
  const delta = last - first
  return `${last} (${delta >= 0 ? '+' : ''}${delta})`
}

function extrema(samples, getter, mode) {
  const values = samples.map(getter).filter(Number.isFinite)
  if (values.length === 0) return null
  return mode === 'min' ? Math.min(...values) : Math.max(...values)
}

function summarize(samples, metadata, interruptedEarly) {
  const first = samples[0]
  const last = samples.at(-1)
  const warnings = []
  if (!samples.some((sample) => sample.app.detected)) {
    warnings.push('1DevTool was not detected. Run the collector while the packaged app is still open.')
  }
  const rssGrowth = last && first ? last.app.rssBytes - first.app.rssBytes : 0
  const treeRssGrowth = last && first ? last.app.treeRssBytes - first.app.treeRssBytes : 0
  const peakRss = extrema(samples, (sample) => sample.app.rssBytes, 'max')
  const peakTreeRss = extrema(samples, (sample) => sample.app.treeRssBytes, 'max')
  const peakCpu = extrema(samples, (sample) => sample.app.cpuPercent, 'max')
  const minAvailable = extrema(samples, (sample) => sample.system.availableMemoryBytes, 'min')
  const peakSwap = extrema(samples, (sample) => sample.system.swapUsedBytes, 'max')
  const firstHandles = first?.app.handleCount
  const lastHandles = last?.app.handleCount
  const handleGrowth = Number.isFinite(firstHandles) && Number.isFinite(lastHandles) ? lastHandles - firstHandles : null
  const maxRevoked = extrema(samples, (sample) => sample.app.descriptors?.revoked, 'max')
  const firstPtmx = samples.find((sample) => sample.app.descriptors)?.app.descriptors?.ptmx
  const lastPtmx = [...samples].reverse().find((sample) => sample.app.descriptors)?.app.descriptors?.ptmx
  const maxProcessCount = extrema(samples, (sample) => sample.app.processCount, 'max')
  const firstProcessCount = first?.app.processCount
  const lastProcessCount = last?.app.processCount
  const firstTreeProcessCount = first?.app.treeProcessCount
  const lastTreeProcessCount = last?.app.treeProcessCount
  const maxTreeProcessCount = extrema(samples, (sample) => sample.app.treeProcessCount, 'max')
  const firstTerminalChildCount = first?.app.terminalChildCount
  const lastTerminalChildCount = last?.app.terminalChildCount

  if (rssGrowth > 512 * 1024 * 1024) warnings.push(`1DevTool RSS grew ${formatBytes(rssGrowth)} during this short capture.`)
  if (peakRss > 4 * 1024 * 1024 * 1024) warnings.push(`1DevTool Electron-owned RSS peaked at ${formatBytes(peakRss)}.`)
  if (treeRssGrowth > 1024 * 1024 * 1024) warnings.push(`1DevTool plus terminal descendants grew ${formatBytes(treeRssGrowth)} during this short capture.`)
  if (peakTreeRss > 8 * 1024 * 1024 * 1024) warnings.push(`1DevTool plus terminal descendants peaked at ${formatBytes(peakTreeRss)}.`)
  if (minAvailable !== null && minAvailable < os.totalmem() * 0.1) warnings.push(`Available system memory fell to ${formatBytes(minAvailable)}.`)
  if (peakSwap > 1024 * 1024 * 1024) warnings.push(`Swap/page-file use reached ${formatBytes(peakSwap)}; sustained paging can freeze the desktop.`)
  if (handleGrowth !== null && handleGrowth > 1_000) warnings.push(`1DevTool handles/descriptors grew by ${handleGrowth} during this capture.`)
  if (Number.isFinite(maxRevoked) && maxRevoked > 0) warnings.push(`The macOS 1DevTool process tree held up to ${maxRevoked} revoked descriptors.`)
  if (Number.isFinite(firstPtmx) && Number.isFinite(lastPtmx) && lastPtmx - firstPtmx >= 3) {
    warnings.push(`macOS 1DevTool PTY descriptors grew from ${firstPtmx} to ${lastPtmx}.`)
  }
  if (Number.isFinite(firstProcessCount) && Number.isFinite(lastProcessCount) && lastProcessCount - firstProcessCount >= 5) {
    warnings.push(`The Electron-owned process set grew from ${firstProcessCount} to ${lastProcessCount} processes.`)
  }
  if (extrema(samples, (sample) => sample.app.instanceCount, 'max') > 1) {
    warnings.push('More than one 1DevTool desktop instance was detected; totals combine those instances.')
  }

  const lines = [
    '1DevTool long-session diagnostic summary',
    '==========================================',
    '',
    `Collector version: ${SCRIPT_VERSION}`,
    `Label: ${metadata.label}`,
    `Platform: ${metadata.platform} ${metadata.release} (${metadata.arch})`,
    `1DevTool version: ${metadata.appVersion || 'not detected'}`,
    `Capture: ${first?.sampledAt || 'none'} to ${last?.sampledAt || 'none'}`,
    `Samples: ${samples.length}${interruptedEarly ? ' (stopped with Ctrl+C)' : ''}`,
    '',
    'Trend summary',
    '-------------',
    `1DevTool desktop instances: ${last?.app.instanceCount ?? 'unknown'}`,
    `Electron-owned process count: ${formatCountDelta(firstProcessCount, lastProcessCount)}; peak ${maxProcessCount ?? 'unknown'}`,
    `Whole app tree process count: ${formatCountDelta(firstTreeProcessCount, lastTreeProcessCount)}; peak ${maxTreeProcessCount ?? 'unknown'}`,
    `Terminal-child process count: ${formatCountDelta(firstTerminalChildCount, lastTerminalChildCount)}`,
    `Electron-owned RSS: ${formatBytes(last?.app.rssBytes)} (${rssGrowth >= 0 ? '+' : ''}${formatBytes(rssGrowth)}); peak ${formatBytes(peakRss)}`,
    `Whole app tree RSS: ${formatBytes(last?.app.treeRssBytes)} (${treeRssGrowth >= 0 ? '+' : ''}${formatBytes(treeRssGrowth)}); peak ${formatBytes(peakTreeRss)}`,
    `Terminal-child RSS: ${formatBytes(last?.app.terminalChildRssBytes)}`,
    `1DevTool private bytes: ${formatBytes(last?.app.privateBytes)}`,
    `1DevTool CPU peak: ${Number.isFinite(peakCpu) ? `${peakCpu.toFixed(1)}% (100% = one logical core)` : 'unknown'}`,
    `1DevTool handles/descriptors: ${formatCountDelta(firstHandles, lastHandles)}`,
    `1DevTool threads: ${last?.app.threadCount ?? 'unknown'}`,
    `Available memory minimum: ${formatBytes(minAvailable)} of ${formatBytes(os.totalmem())}`,
    `Swap/page-file peak: ${formatBytes(peakSwap)}`,
    `Disk free at end: ${formatBytes(last?.system.diskFreeBytes)}`,
  ]
  if (process.platform === 'darwin') {
    lines.push(
      `1DevTool /dev/ptmx: ${formatCountDelta(firstPtmx, lastPtmx)}`,
      `Revoked descriptors peak: ${maxRevoked ?? 'unknown'}`,
      `Machine PTY use at last descriptor sample: ${[...samples].reverse().find((sample) => sample.app.descriptors)?.app.descriptors?.machinePtmx ?? 'unknown'} / ${last?.system.ptmxMax ?? 'unknown'}`,
    )
  }
  lines.push('', 'Automated flags (clues, not diagnoses)', '----------------------------------------')
  if (warnings.length === 0) lines.push('No threshold was crossed during this capture. Compare baseline and lagging reports manually.')
  else for (const warning of warnings) lines.push(`- ${warning}`)
  lines.push(
    '',
    'How to interpret',
    '----------------',
    '- Rising RSS/private bytes plus falling available memory or rising swap points to memory pressure.',
    '- Rising handles/descriptors with flat memory points to an OS resource leak.',
    '- Rising /dev/ptmx, revoked, or kqueue counts on macOS points to PTY/native descriptor ownership.',
    '- A stable Electron total with one renderer or GPU process dominating points to that Electron role.',
    '- A growing terminal-child count points to subprocesses that are not being reaped.',
    '- High CPU with stable memory points to a polling/render/repaint loop rather than retained data.',
    '',
    'Privacy note',
    '------------',
    'This report omits process command lines, prompts/transcripts, environment variables, usernames, hostnames, IP addresses, project paths, and application-file contents.',
  )
  return { text: `${lines.join('\n')}\n`, warnings }
}

function scanDirectoryMetadata(root) {
  const startedAt = Date.now()
  const stack = [{ absolute: root, group: '(root)' }]
  const groups = new Map()
  let files = 0
  let directories = 0
  let bytes = 0
  let incomplete = false

  while (stack.length > 0) {
    if (files + directories >= MAX_METADATA_FILES || Date.now() - startedAt >= METADATA_SCAN_BUDGET_MS) {
      incomplete = true
      break
    }
    const current = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(current.absolute, { withFileTypes: true })
    } catch {
      continue
    }
    directories += 1
    for (const entry of entries) {
      const absolute = path.join(current.absolute, entry.name)
      const group = current.group === '(root)' ? appDataGroup(entry.name) : current.group
      if (entry.isDirectory()) {
        stack.push({ absolute, group })
        continue
      }
      if (!entry.isFile()) continue
      files += 1
      let size = 0
      try { size = fs.statSync(absolute).size } catch { /* raced file deletion */ }
      bytes += size
      const existing = groups.get(group) || { files: 0, bytes: 0 }
      existing.files += 1
      existing.bytes += size
      groups.set(group, existing)
    }
  }
  return {
    exists: true,
    files,
    directories,
    bytes,
    incomplete,
    groups: [...groups.entries()]
      .map(([name, stats]) => ({ name, ...stats }))
      .sort((left, right) => right.bytes - left.bytes)
      .slice(0, 30),
  }
}

const SAFE_APP_DATA_GROUPS = new Map([
  ['cache', 'Cache'],
  ['code cache', 'Code Cache'],
  ['gpucache', 'GPUCache'],
  ['dawncache', 'DawnCache'],
  ['blob_storage', 'blob_storage'],
  ['session storage', 'Session Storage'],
  ['local storage', 'Local Storage'],
  ['indexeddb', 'IndexedDB'],
  ['network', 'Network'],
  ['logs', 'logs'],
  ['tasks', 'tasks'],
  ['pty-daemon', 'pty-daemon'],
  ['updater', 'updater'],
  ['crashpad', 'Crashpad'],
  ['databases', 'databases'],
])

function appDataGroup(name) {
  return SAFE_APP_DATA_GROUPS.get(String(name).toLowerCase()) || '(other redacted entries)'
}

function collectAppDataMetadata() {
  const candidates = process.platform === 'darwin'
    ? [
        path.join(os.homedir(), 'Library', 'Application Support', '1DevTool'),
        path.join(os.homedir(), 'Library', 'Application Support', '1devtool'),
      ]
    : [
        process.env.APPDATA ? path.join(process.env.APPDATA, '1DevTool') : null,
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, '1DevTool') : null,
      ]
  const unique = [...new Set(candidates.filter(Boolean).map((candidate) => path.resolve(candidate)))]
  return unique.map((candidate, index) => ({
    location: `candidate-${index + 1}`,
    ...(fs.existsSync(candidate) ? scanDirectoryMetadata(candidate) : { exists: false }),
  }))
}

function collectMacCrashMetadata() {
  const root = path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports')
  if (!fs.existsSync(root)) return []
  const cutoff = Date.now() - 14 * 24 * 60 * 60_000
  const reports = []
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !/^1devtool/i.test(entry.name)) continue
      try {
        const stat = fs.statSync(path.join(root, entry.name))
        if (stat.mtimeMs < cutoff) continue
        reports.push({ modifiedAt: stat.mtime.toISOString(), bytes: stat.size, kind: path.extname(entry.name).slice(1) || 'report' })
      } catch { /* report disappeared */ }
    }
  } catch { /* diagnostics directory unavailable */ }
  return reports.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt)).slice(0, 30)
}

const WINDOWS_EVENT_SCRIPT = String.raw`
$start = (Get-Date).AddDays(-2)
$events = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime=$start; Level=1,2,3 } -ErrorAction SilentlyContinue |
  Where-Object { $_.Message -match '1DevTool|1devtool.exe' } |
  Select-Object -First 30 @{Name='time';Expression={$_.TimeCreated.ToUniversalTime().ToString('o')}}, Id, ProviderName, LevelDisplayName, Message)
$events | ConvertTo-Json -Compress -Depth 3
`

function redactText(value) {
  let text = String(value || '')
  const home = os.homedir()
  if (home) text = text.split(home).join('<HOME>')
  text = text.replace(/C:\\Users\\[^\\\s]+/gi, 'C:\\Users\\<USER>')
  // Event Viewer messages can contain arbitrary workspace paths. Replace the
  // rest of any path-bearing line rather than trying to preserve a partial
  // path and accidentally exposing a project/directory name with spaces.
  text = text.replace(/\b[A-Za-z]:\\[^\r\n]*/g, '<PATH>')
  text = text.replace(/\\\\[^\r\n]*/g, '<UNC_PATH>')
  text = text.replace(/\/(?:Users|home)\/[^\r\n]*/g, '<PATH>')
  text = text.replace(/\b(?:sk|ghp|github_pat|xox[baprs]|AIza)[-_A-Za-z0-9]{12,}\b/g, '<REDACTED_TOKEN>')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer <REDACTED>')
  return text.slice(0, 8_000)
}

function collectWindowsEvents() {
  const parsed = safeJsonParse(runPowerShell('Windows Application events', WINDOWS_EVENT_SCRIPT, 15_000), [], 'Windows events')
  const events = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
  return events.map((event) => ({
    time: event.time || null,
    id: event.Id ?? null,
    provider: safeProcessName(event.ProviderName),
    level: safeProcessName(event.LevelDisplayName),
    message: redactText(event.Message),
  }))
}

function isoFileStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z').replace('T', '-')
}

function reportReadme(options) {
  return `1DevTool long-session diagnostic report

Label: ${options.label}

Give this directory or its zip archive to the 1DevTool developer. The most
useful comparison is one report captured soon after startup and another
captured when the app becomes laggy.

Files:
  summary.txt                 Human-readable peaks, growth, and clues
  samples.jsonl               Full bounded time-series snapshots
  app-processes.csv           Per-role 1DevTool process resource trends
  system-top-processes.csv    Top CPU and memory consumers (names only)
  environment.json            OS and collector metadata
  app-data-metadata.json      Counts/sizes only; no application-file contents
  recent-os-reports.json      Crash metadata or redacted Windows app events
  collector-errors.log        Best-effort command failures, if any

Privacy contract:
  No process command lines, prompts/transcripts, environment variables,
  usernames, hostnames, IP addresses, project paths, or application-file
  contents are included. Windows event messages have home paths and common
  credential-shaped values redacted.
`
}

function archiveReport(reportDir) {
  const archivePath = `${reportDir}.zip`
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', reportDir, archivePath], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: COMMAND_OUTPUT_LIMIT,
    })
    if (result.error || result.status !== 0) {
      recordCommandError('archive report with ditto', result)
      return null
    }
    return archivePath
  }
  const escapedDir = reportDir.replace(/'/g, "''")
  const escapedArchive = archivePath.replace(/'/g, "''")
  const output = runPowerShell(
    'archive report with Compress-Archive',
    `Compress-Archive -LiteralPath '${escapedDir}' -DestinationPath '${escapedArchive}' -Force`,
    60_000,
  )
  if (!fs.existsSync(archivePath)) {
    if (output) collectorErrors.push(`${new Date().toISOString()} archive report: archive not found after PowerShell completed`)
    return null
  }
  return archivePath
}

function waitInterruptibly(milliseconds) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const tick = () => {
      if (interrupted || Date.now() - startedAt >= milliseconds) {
        resolve()
        return
      }
      setTimeout(tick, Math.min(250, milliseconds - (Date.now() - startedAt)))
    }
    tick()
  })
}

async function main() {
  let options
  try {
    options = parseArguments(process.argv.slice(2))
  } catch (error) {
    fail(error.message)
    process.stderr.write('Use --help for usage.\n')
    return
  }
  if (options.help) {
    process.stdout.write(HELP)
    return
  }
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    fail(`unsupported platform: ${process.platform}; this customer collector supports macOS and Windows`)
    return
  }
  const nodeMajor = finiteNumber(process.versions.node.split('.')[0], 0)
  if (nodeMajor < 18) {
    fail(`Node.js 18 or newer is required (found ${process.versions.node})`)
    return
  }

  fs.mkdirSync(options.outputParent, { recursive: true })
  const reportDir = path.join(options.outputParent, `1devtool-diagnostics-${options.label}-${isoFileStamp()}`)
  fs.mkdirSync(reportDir, { recursive: false, mode: 0o700 })
  fs.writeFileSync(path.join(reportDir, 'README.txt'), reportReadme(options), { encoding: 'utf8', mode: 0o600 })

  process.on('SIGINT', () => {
    if (!interrupted) process.stdout.write('\nCtrl+C received; finalizing the partial report...\n')
    interrupted = true
  })

  const metadata = {
    collectorVersion: SCRIPT_VERSION,
    label: options.label,
    platform: process.platform,
    release: os.release(),
    arch: os.arch(),
    cpuModel: safeProcessName(os.cpus()[0]?.model),
    cpuCores: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    nodeVersion: process.versions.node,
    appVersion: null,
    requestedDurationSeconds: options.durationSeconds,
    intervalSeconds: options.intervalSeconds,
    startedAt: new Date().toISOString(),
  }

  process.stdout.write(`Collecting 1DevTool diagnostics into:\n${reportDir}\n`)
  process.stdout.write(options.durationSeconds > 0
    ? `Sampling every ${options.intervalSeconds}s for ${options.durationSeconds}s. Press Ctrl+C to finish early.\n`
    : 'Capturing one snapshot.\n')

  const samples = []
  const startedAtMs = Date.now()
  let sampleIndex = 0
  do {
    const sampledAtMs = Date.now()
    let processResult
    let system
    let descriptors = null
    if (process.platform === 'darwin') {
      processResult = collectMacProcesses()
      system = collectMacSystem()
      if (sampleIndex === 0 || sampleIndex % Math.max(1, Math.round(30 / options.intervalSeconds)) === 0) {
        descriptors = collectMacDescriptors(processResult.app)
      }
      if (!metadata.appVersion) {
        metadata.appVersion = extractMacAppVersion(processResult.app.filter((item) => processResult.roots.has(item.pid)))
      }
    } else {
      processResult = collectWindowsProcesses(sampledAtMs)
      system = processResult.system
      if (!metadata.appVersion) {
        metadata.appVersion = processResult.app.map((item) => item.fileVersion).find(Boolean) || null
      }
    }

    const sample = buildSample(sampleIndex, sampledAtMs, processResult, system, descriptors)
    samples.push(sample)
    writeSample(reportDir, sample)
    const available = sample.system.availableMemoryBytes
    const progress = options.durationSeconds > 0
      ? ` ${Math.min(options.durationSeconds, Math.round((sampledAtMs - startedAtMs) / 1000))}/${options.durationSeconds}s`
      : ''
    process.stdout.write(
      `[${sample.index}]${progress} Electron=${sample.app.processCount} processes/${formatBytes(sample.app.rssBytes)}, `
      + `whole-tree=${sample.app.treeProcessCount}/${formatBytes(sample.app.treeRssBytes)}, `
      + `CPU=${sample.app.cpuPercent.toFixed(1)}%, available=${formatBytes(available)}, swap=${formatBytes(sample.system.swapUsedBytes)}\n`,
    )

    sampleIndex += 1
    if (interrupted || options.durationSeconds === 0) break
    const elapsed = (Date.now() - startedAtMs) / 1000
    if (elapsed >= options.durationSeconds) break
    await waitInterruptibly(Math.min(options.intervalSeconds, options.durationSeconds - elapsed) * 1000)
  } while (!interrupted)

  metadata.finishedAt = new Date().toISOString()
  metadata.actualDurationSeconds = (Date.now() - startedAtMs) / 1000
  fs.writeFileSync(path.join(reportDir, 'environment.json'), `${JSON.stringify(metadata, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })

  const appDataMetadata = collectAppDataMetadata()
  fs.writeFileSync(path.join(reportDir, 'app-data-metadata.json'), `${JSON.stringify(appDataMetadata, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  const osReports = process.platform === 'darwin' ? collectMacCrashMetadata() : collectWindowsEvents()
  fs.writeFileSync(path.join(reportDir, 'recent-os-reports.json'), `${JSON.stringify(osReports, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })

  const summary = summarize(samples, metadata, interrupted)
  fs.writeFileSync(path.join(reportDir, 'summary.txt'), summary.text, { encoding: 'utf8', mode: 0o600 })
  if (collectorErrors.length > 0) {
    fs.writeFileSync(path.join(reportDir, 'collector-errors.log'), `${collectorErrors.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  let archivePath = null
  if (options.archive) archivePath = archiveReport(reportDir)
  if (collectorErrors.length > 0) {
    fs.writeFileSync(path.join(reportDir, 'collector-errors.log'), `${collectorErrors.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  process.stdout.write('\nCapture complete.\n')
  process.stdout.write(`Report directory: ${reportDir}\n`)
  if (archivePath) process.stdout.write(`Send this archive: ${archivePath}\n`)
  else if (options.archive) process.stdout.write('Archive creation failed; send the report directory instead.\n')
  if (summary.warnings.length > 0) {
    process.stdout.write('Clues detected:\n')
    for (const warning of summary.warnings) process.stdout.write(`- ${warning}\n`)
  }
}

await main()
