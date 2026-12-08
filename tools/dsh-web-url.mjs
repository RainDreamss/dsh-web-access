#!/usr/bin/env node
/**
 * dsh-web-url — the DSH Go launcher: read the current token, prove it is live,
 * print the banner, then babysit the connection.
 *
 * DSH Go runs one command over SSH and reads a `dsh web: <url>` banner from its
 * stdout; the process must stay alive for as long as the tunnel is needed. This
 * file is the whole contract:
 *
 *   - read-only: it only reads `token.env`, never writes, renames or chmods;
 *   - one implementation for every endpoint, Node only (dsh ships Node itself);
 *   - lifetime = the SSH session (parent gone -> exit) or the dsh instance
 *     (token rotated -> exit so the app reconnects with a fresh one).
 *
 * Liveness is a probe, not a PID check: the PID in the state file belongs to the
 * process that wrote it, which is meaningless across an OS boundary (WSL reads
 * a Windows PID, and vice versa):
 *
 *   GET <origin>/?token=<token>
 *     2xx/3xx -> this token belongs to the live instance
 *     401/403 -> stale file; another instance is (or will be) published
 *     refused -> the listener is not up
 *
 * Where the state file lives depends on the deployment, so it is discovered:
 *
 *   Linux/macOS, dsh on this machine    $DSH_HOME or ~/.dsh
 *   Windows, dsh on this machine        %DSH_HOME% or %USERPROFILE%\.dsh
 *   WSL, dsh on the Windows host        /mnt/c/Users/<who>/.dsh
 *
 * Candidates are ranked by the probe first (the token a live listener accepts is
 * the right one) and by mtime second, and `--check --verbose` prints the whole
 * decision.
 *
 * Options: --once --json --check --state PATH --dsh-home PATH --interval SEC
 *          --timeout SEC --unit NAME --no-probe --verbose --version --help
 * Exit codes: 0 ok / rotated / parent gone; 1 usage or unreadable state;
 * 2 no state file within the timeout; 3 listener unreachable or token rejected
 * for the whole timeout. stdout carries only the banner; diagnostics use stderr.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, delimiter } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { spawn } from 'node:child_process'

const BANNER_PREFIX = 'dsh web: '
const BANNER_RE = /^dsh web: https?:\/\/\S+$/
const STARTUP_POLL_MS = 500
const PROBE_TIMEOUT_MS = 3000
const VERSION = '1.0.0'

/** Diagnostics go to stderr; stdout carries only the banner. */
function log(message) {
  try {
    process.stderr.write(`dsh-web-url: ${message}\n`)
  } catch {
    // stderr itself is gone; nothing sensible to do
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function usage() {
  return [
    'Usage: dsh-web-url [options]',
    '',
    'Prints the `dsh web: <url>` banner for the CURRENT dsh web instance and',
    'stays alive while DSH Go holds the SSH tunnel.',
    '',
    '  --once            print the banner once and exit (no watchdog)',
    '  --json            print the snapshot as JSON instead of the banner',
    '  --check           run assertions and report pass/fail (exit 1 on failure)',
    '  --state PATH      state file (default: discovered, see below)',
    '  --dsh-home PATH   dsh home holding dsh-web-access/token.env',
    '  --interval SEC    watchdog poll interval (default 5)',
    '  --timeout SEC     how long to wait for a usable state file (default 60)',
    '  --unit NAME       systemd user unit (default dsh-web.service, Linux only)',
    '  --no-probe        skip the HTTP liveness probe',
    '  --verbose         log decisions to stderr',
    '  --version         print the version',
    '  --help            show this text',
    '',
    'Without --state the state file is discovered: $DSH_HOME, then ~/.dsh, then',
    '(on Linux) <mount>/Users/*/.dsh under mounted Windows drives. Candidates are',
    'ranked by HTTP probe first and mtime second; DSH_WEB_SEARCH_ROOTS overrides',
    'the mounted-drive roots (for tests).',
    '',
    'DSH Go appends `--host/--port/--no-open` to the launch command; they are',
    'accepted and ignored here (the state file is the source of truth).',
  ].join('\n')
}

/** Parse one `KEY='value'` line written by index.js (single-quote escaped). */
function unquote(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("'\\''", "'")
  }
  return value
}

function parseEnv(text) {
  const map = {}
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (match !== null) map[match[1]] = unquote(match[2])
  }
  return map
}

function parseArgs(argv) {
  const opts = {
    once: false,
    json: false,
    check: false,
    verbose: false,
    help: false,
    version: false,
    probe: !(process.env.DSH_WEB_NO_PROBE !== undefined && process.env.DSH_WEB_NO_PROBE !== ''),
    state: process.env.DSH_WEB_STATE ?? '',
    dshHome: process.env.DSH_HOME ?? '',
    unit: process.env.DSH_WEB_UNIT ?? 'dsh-web.service',
    interval: Number(process.env.DSH_WEB_ATTACH_INTERVAL ?? 5),
    timeout: Number(process.env.DSH_WEB_ATTACH_TIMEOUT ?? 60),
    ignored: [],
  }
  const next = (index, flag) => {
    if (index + 1 >= argv.length) throw new Error(`${flag} needs a value`)
    return argv[index + 1]
  }
  const positive = (raw, flag) => {
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} must be a positive number`)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    // DSH Go appends its own `dsh web` flags to the launch command, e.g.
    // `--host 127.0.0.1 --port 0 --no-open`. They target dsh itself, not this
    // launcher (which reads host/port/token from the state file), so accept and
    // ignore them.
    if (/^--(host|port)=/.test(arg)) {
      opts.ignored.push(arg)
      continue
    }
    switch (arg) {
      case '--once': opts.once = true; break
      case '--json': opts.json = true; break
      case '--check': opts.check = true; break
      case '--verbose': opts.verbose = true; break
      case '--no-probe': opts.probe = false; break
      case '--help': case '-h': opts.help = true; break
      case '--version': case '-v': opts.version = true; break
      case '--state': opts.state = next(i, arg); i += 1; break
      case '--dsh-home': opts.dshHome = next(i, arg); i += 1; break
      case '--unit': opts.unit = next(i, arg); i += 1; break
      case '--interval': opts.interval = positive(next(i, arg), arg); i += 1; break
      case '--timeout': opts.timeout = positive(next(i, arg), arg); i += 1; break
      case '--host':
      case '--port': {
        const value = next(i, arg)
        opts.ignored.push(`${arg} ${value}`)
        i += 1
        break
      }
      case '--open':
      case '--no-open': opts.ignored.push(arg); break
      default: throw new Error(`unknown option: ${arg}`)
    }
  }
  if (!Number.isFinite(opts.interval) || opts.interval <= 0) {
    throw new Error('--interval must be a positive number')
  }
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) {
    throw new Error('--timeout must be a positive number')
  }
  return opts
}

/** Read and normalise one state file. Returns null when it is missing. */
function readState(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error(`cannot read ${file}: ${error.code ?? error.message}`)
  }
  const env = parseEnv(text)
  const url = env.DSH_WEB_URL ?? ''
  let token = env.DSH_WEB_TOKEN ?? ''
  if (token === '' && url !== '') {
    try {
      token = new URL(url).searchParams.get('token') ?? ''
    } catch {
      token = ''
    }
  }
  return {
    file,
    url,
    token,
    port: env.DSH_WEB_PORT ?? '',
    pid: env.DSH_WEB_PID === undefined ? null : Number(env.DSH_WEB_PID),
    updated: env.DSH_WEB_UPDATED ?? '',
  }
}

/** Mounted Windows drives (WSL), or the test override. */
function windowsRoots() {
  const override = process.env.DSH_WEB_SEARCH_ROOTS
  if (override !== undefined && override !== '') {
    return override.split(delimiter).filter(Boolean)
  }
  if (process.platform !== 'linux') return []
  let entries
  try {
    entries = readdirSync('/mnt', { withFileTypes: true })
  } catch {
    return []
  }
  const roots = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const root = join('/mnt', entry.name)
    try {
      if (statSync(join(root, 'Users')).isDirectory()) roots.push(root)
    } catch {
      // not a Windows drive
    }
  }
  return roots
}

/**
 * Files worth reading, newest first. An explicit --state (or DSH_WEB_STATE)
 * short-circuits discovery.
 */
function candidates(opts) {
  if (opts.state !== '') return [{ path: opts.state, source: 'explicit', mtime: 0 }]
  const list = []
  const add = (path, source) => {
    if (list.some((item) => item.path === path)) return
    let stat
    try {
      stat = statSync(path)
    } catch {
      return
    }
    if (!stat.isFile()) return
    list.push({ path, source, mtime: stat.mtimeMs })
  }

  if (opts.dshHome !== '') add(join(opts.dshHome, 'dsh-web-access', 'token.env'), 'DSH_HOME')
  add(join(homedir(), '.dsh', 'dsh-web-access', 'token.env'), 'home')
  for (const root of windowsRoots()) {
    let users
    try {
      users = readdirSync(join(root, 'Users'), { withFileTypes: true })
    } catch {
      continue
    }
    for (const user of users) {
      if (!user.isDirectory()) continue
      add(join(root, 'Users', user.name, '.dsh', 'dsh-web-access', 'token.env'), 'windows-mount')
    }
  }
  return list.sort((a, b) => b.mtime - a.mtime)
}

/** Classify the probe answer. */
function classifyStatus(status) {
  if (status >= 200 && status < 400) return { ok: true, kind: 'ok', status }
  if (status === 401 || status === 403) return { ok: false, kind: 'stale', status }
  return { ok: false, kind: 'status', status }
}

/** GET <url> once; never follows redirects, never throws. */
function probe(url, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let target
    try {
      target = new URL(url)
    } catch {
      resolve({ ok: false, kind: 'invalid' })
      return
    }
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.get(target, { headers: { connection: 'close' } }, (response) => {
      response.resume()
      resolve(classifyStatus(response.statusCode ?? 0))
    })
    request.setTimeout(timeoutMs, () => {
      request.destroy(Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT' }))
    })
    request.on('error', (error) => {
      resolve({ ok: false, kind: 'network', code: error.code ?? error.message })
    })
  })
}

function probeDetail(result) {
  if (result.code !== undefined) return result.code
  if (result.status !== undefined) return `HTTP ${result.status}`
  return result.kind
}

/** systemd helpers (Linux only; silently skipped elsewhere). */
function systemctl(unit, ...args) {
  return new Promise((resolve) => {
    const child = spawn('systemctl', ['--user', ...args, unit], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`,
      },
    })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.on('error', () => resolve({ ok: false, out: '' }))
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim() }))
  })
}

async function systemdMainPid(unit) {
  if (process.platform !== 'linux') return null
  const result = await systemctl(unit, 'show', '-p', 'MainPID', '--value')
  if (!result.ok) return null
  const pid = Number(result.out)
  return Number.isFinite(pid) && pid > 0 ? pid : null
}

async function ensureUnit(opts) {
  if (process.platform !== 'linux') return
  const result = await systemctl(opts.unit, 'start')
  if (opts.verbose) log(`systemctl --user start ${opts.unit} -> ${result.ok ? 'ok' : 'failed'}`)
}

/** Current parent pid: /proc is authoritative on Linux, process.ppid elsewhere. */
function ppidOf() {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync('/proc/self/stat', 'utf8')
      const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return Number(tail[1])
    } catch {
      // fall through
    }
  }
  return process.ppid
}

/**
 * Is the process that spawned us still around?
 *
 * Linux gets the authoritative answer from /proc (the pid changes when sshd
 * re-parents us to init). Elsewhere process.ppid may be static, so the pid is
 * probed: a dead pid raises ESRCH. (On Windows the SSH server also kills the
 * child on disconnect, so this is a safety net rather than the only guard.)
 */
function parentAlive(initial) {
  if (ppidOf() !== initial) return false
  if (process.platform === 'linux') return true
  try {
    process.kill(initial, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

/**
 * Wait until a candidate names a usable, live instance.
 * @returns {Promise<{snapshot: object, verified: boolean} | {code: number}>}
 */
async function resolveSnapshot(opts) {
  const deadline = Date.now() + opts.timeout * 1000
  let sawState = false
  let triedUnit = false
  let last = 'timed out'
  for (;;) {
    for (const candidate of candidates(opts)) {
      let snapshot
      try {
        snapshot = readState(candidate.path)
      } catch (error) {
        last = String(error.message)
        continue
      }
      if (snapshot === null) continue
      sawState = true
      if (opts.verbose) {
        log(`candidate ${snapshot.file} (${candidate.source}) url=${redact(snapshot.url)}`)
      }
      if (snapshot.url === '' || snapshot.token === '') {
        last = 'state file lacks DSH_WEB_URL / DSH_WEB_TOKEN'
        continue
      }
      if (!opts.probe) return { snapshot, verified: false }
      const answer = await probe(snapshot.url)
      if (answer.ok) return { snapshot, verified: true }
      last = answer.kind === 'stale' ? 'stale token' : probeDetail(answer)
      if (opts.verbose) log(`${snapshot.file}: ${probeDetail(answer)}; waiting`)
    }
    if (Date.now() >= deadline) break
    if (!sawState && !triedUnit) {
      triedUnit = true
      await ensureUnit(opts)
    }
    await sleep(STARTUP_POLL_MS)
  }
  if (opts.verbose) log(`no usable instance within ${opts.timeout}s (${last})`)
  return { code: sawState ? 3 : 2 }
}

/** Render the DSH Go banner line. */
function banner(snapshot) {
  return `${BANNER_PREFIX}${snapshot.url}`
}

/** Hide the token in human-facing output; the state file stays as-is. */
function redact(text) {
  return String(text).replace(/([?&]token=)[^&\s]+/g, '$1***')
}

/**
 * Watchdog: follow the instance and the SSH session.
 * @returns {Promise<number>} exit code
 */
async function watch(opts, started) {
  const initialParent = ppidOf()
  let failures = 0
  for (;;) {
    await sleep(opts.interval * 1000)
    if (!parentAlive(initialParent)) {
      if (opts.verbose) log('parent changed (SSH session ended)')
      return 0
    }
    let current = null
    try {
      current = readState(started.file)
    } catch (error) {
      log(String(error.message))
    }
    if (current !== null && current.url !== '' && current.url !== started.url) {
      if (opts.verbose) log('instance rotated (state file URL changed)')
      return 0
    }
    if (!opts.probe) continue
    const answer = await probe(started.url)
    switch (answer.kind) {
      case 'stale':
        if (opts.verbose) log('token rejected; instance rotated or stopped')
        return 0
      case 'network':
      case 'status':
        failures += 1
        if (failures * opts.interval >= opts.timeout) {
          log(`listener unreachable for ${opts.timeout}s (${probeDetail(answer)})`)
          return 3
        }
        break
      default:
        failures = 0
    }
  }
}

/** --check: assertions on the state file, the probe and the banner format. */
async function runCheck(opts) {
  let failed = false
  const report = (name, ok, detail = '') => {
    if (!ok) failed = true
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}\n`)
  }

  const list = candidates(opts)
  if (opts.verbose) log(`candidates: ${list.length}`)
  let snapshot = null
  for (const candidate of list) {
    if (opts.verbose) log(`candidate ${candidate.path} (${candidate.source})`)
    let current
    try {
      current = readState(candidate.path)
    } catch (error) {
      report('state file exists', false, String(error.message))
      return 1
    }
    if (current === null) continue
    if (snapshot === null) snapshot = current
    if (opts.probe && current.url !== '' && (await probe(current.url)).ok) {
      snapshot = current
      break
    }
  }
  if (snapshot === null) {
    report('state file exists', false, opts.state === '' ? 'no candidate found' : opts.state)
    return 1
  }
  report('state file exists', true)

  const hasUrl = /^https?:\/\//.test(snapshot.url)
  report('DSH_WEB_URL is http(s)', hasUrl, snapshot.url === '' ? 'empty' : redact(snapshot.url))
  report('DSH_WEB_TOKEN is non-empty', snapshot.token !== '')
  report('DSH_WEB_PID is numeric', Number.isFinite(snapshot.pid) && snapshot.pid > 0, String(snapshot.pid))
  report('banner format matches dsh web', BANNER_RE.test(banner(snapshot)), redact(banner(snapshot)))

  const mainPid = await systemdMainPid(opts.unit)
  if (mainPid !== null) {
    report('state PID is the systemd MainPID', mainPid === snapshot.pid,
      `file=${snapshot.pid} main=${mainPid}`)
  } else if (opts.verbose) {
    log('systemd not available for this platform/session; skipping MainPID assertion')
  }

  if (opts.probe) {
    const answer = await probe(snapshot.url)
    report('token accepted by the live listener', answer.ok, probeDetail(answer))
  } else {
    log('probe disabled by --no-probe')
  }
  return failed ? 1 : 0
}

async function main() {
  process.stdout.on('error', (error) => {
    if (error.code === 'EPIPE') process.exit(0)
  })

  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    log(String(error.message))
    process.stderr.write(`${usage()}\n`)
    return 1
  }
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return 0
  }
  if (opts.version) {
    process.stdout.write(`dsh-web-url ${VERSION} (node ${process.version}, ${process.platform}/${process.arch})\n`)
    return 0
  }
  if (opts.verbose) {
    log(`probe=${opts.probe} interval=${opts.interval}s timeout=${opts.timeout}s`)
    if (opts.ignored.length > 0) log(`ignored dsh web flags: ${opts.ignored.join(' ')}`)
  }

  if (opts.check) return runCheck(opts)

  const resolved = await resolveSnapshot(opts)
  if (resolved.code !== undefined) return resolved.code
  const { snapshot, verified } = resolved

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({
      status: 'ok',
      url: snapshot.url,
      token: snapshot.token,
      port: snapshot.port,
      pid: snapshot.pid,
      updated: snapshot.updated,
      file: snapshot.file,
      verified,
    })}\n`)
  } else {
    process.stdout.write(`${banner(snapshot)}\n`)
  }
  if (opts.once) return 0

  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
  return watch(opts, snapshot)
}

process.exitCode = await main()
