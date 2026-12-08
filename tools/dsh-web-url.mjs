#!/usr/bin/env node
/**
 * dsh-web-url — cross-platform launcher for DSH Go's "managed start" mode.
 *
 * DSH Go runs one shell command over SSH and reads the `dsh web: <url>` banner
 * from its stdout; the process must stay alive for as long as the tunnel is
 * needed. `tools/dsh-web-attach.sh` does that with systemd + /proc, which only
 * exists on Linux. This file is the same contract in plain Node, so one
 * implementation covers Linux, Windows and WSL:
 *
 *   - Linux (systemd): still prefers the shell script, but works here too.
 *   - Windows: there is no /bin/sh, but DSH always ships a Node runtime
 *     (`ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe"`, or a real node.exe).
 *   - WSL / SSH-into-a-VM: reads the state file from the other side of the
 *     mount and talks HTTP to the listener that is reachable from here.
 *
 * Why not PID: `token.env` carries the PID of the process that *wrote* it. In
 * WSL that is a Windows PID and `process.kill(pid, 0)` cannot see it (and vice
 * versa), so liveness is decided by an HTTP probe instead:
 *
 *   GET <origin>/?token=<token>
 *     2xx/3xx -> this token belongs to the live instance
 *     401/403 -> stale file, another instance is (or will be) published
 *     refused -> the listener is not up
 *
 * The PID is still printed in `--json`/`--check` and, on Linux only, compared
 * with `systemctl --user show -p MainPID` when systemd is reachable.
 *
 * Usage (DSH Go -> host -> 启动命令):
 *   Linux:    node /home/<user>/bin/dsh-web-url.mjs
 *   Windows:  set "ELECTRON_RUN_AS_NODE=1" && "<DSH>\DeepSeek Harness.exe" "C:\Users\<u>\bin\dsh-web-url.mjs"
 *   WSL:      DSH_HOME=/mnt/c/Users/<u>/.dsh node /mnt/c/Users/<u>/bin/dsh-web-url.mjs
 *
 * Options: --once  --json  --check  --state PATH  --interval SEC  --timeout SEC
 *          --unit NAME  --no-probe  --verbose  --help
 * Env:     DSH_HOME  DSH_WEB_STATE  DSH_WEB_UNIT
 *          DSH_WEB_ATTACH_INTERVAL  DSH_WEB_ATTACH_TIMEOUT  DSH_WEB_NO_PROBE
 *
 * Exit codes: 0 ok / instance rotated / parent gone; 1 usage or unreadable
 * state; 2 no state file within the timeout; 3 listener unreachable or token
 * rejected for the whole timeout.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BANNER_PREFIX = 'dsh web: '
const BANNER_RE = /^dsh web: https?:\/\/\S+$/
const STARTUP_POLL_MS = 500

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

/** Default state file, mirroring `stateDir()` in index.js. */
function defaultStatePath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'dsh-web-access', 'token.env')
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
    '  --state PATH      state file (default $DSH_HOME/dsh-web-access/token.env)',
    '  --interval SEC    watchdog poll interval (default 5)',
    '  --timeout SEC     how long to wait for a usable state file (default 60)',
    '  --unit NAME       systemd user unit (default dsh-web.service, Linux only)',
    '  --no-probe        skip the HTTP liveness probe',
    '  --verbose         log decisions to stderr',
    '  --help            show this text',
    '',
    'DSH Go appends `--host/--port/--no-open` to the launch command; they are',
    'accepted and ignored here (the state file is the source of truth).',
  ].join('\n')
}

function parseArgs(argv) {
  const opts = {
    once: false,
    json: false,
    check: false,
    verbose: false,
    help: false,
    ignored: [],
    state: process.env.DSH_WEB_STATE ?? '',
    interval: Number(process.env.DSH_WEB_ATTACH_INTERVAL ?? 5),
    timeout: Number(process.env.DSH_WEB_ATTACH_TIMEOUT ?? 60),
    unit: process.env.DSH_WEB_UNIT ?? 'dsh-web.service',
    probe: process.env.DSH_WEB_NO_PROBE === undefined || process.env.DSH_WEB_NO_PROBE === '',
  }
  const next = (index, flag) => {
    if (index + 1 >= argv.length) throw new Error(`${flag} needs a value`)
    return argv[index + 1]
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    // DSH Go appends its own `dsh web` flags to the launch command, e.g.
    // `--host 127.0.0.1 --port 0 --no-open`. They target dsh itself, not this
    // launcher (which reads host/port/token from the state file), so accept and
    // ignore them. tools/dsh-web-attach.sh never looked at "$@", which is why
    // the shell path never tripped over this.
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
      case '--state': opts.state = next(i, arg); i += 1; break
      case '--unit': opts.unit = next(i, arg); i += 1; break
      case '--interval': opts.interval = Number(next(i, arg)); i += 1; break
      case '--timeout': opts.timeout = Number(next(i, arg)); i += 1; break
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
  if (!Number.isFinite(opts.interval) || opts.interval <= 0) throw new Error('--interval must be a positive number')
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) throw new Error('--timeout must be a positive number')
  return opts
}

/** Read and normalise the state file. Returns null when it is missing. */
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
    raw: env,
  }
}

/** Classify the probe answer. */
function classifyStatus(status) {
  if (status >= 200 && status < 400) return { ok: true, status }
  if (status === 401 || status === 403) return { ok: false, kind: 'stale', status }
  return { ok: false, kind: 'status', status }
}

/** GET <url> once; never follows redirects, never throws. */
function probe(url, timeoutMs = 3000) {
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
    request.on('error', (error) => resolve({ ok: false, kind: 'network', code: error.code ?? error.message }))
  })
}

function hasSystemd(unit) {
  if (process.platform !== 'linux') return false
  const result = spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit], {
    encoding: 'utf8',
    env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}` },
  })
  return result.status === 0
}

function systemdMainPid(unit) {
  if (process.platform !== 'linux') return null
  const result = spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit], {
    encoding: 'utf8',
    env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}` },
  })
  if (result.status !== 0) return null
  const pid = Number(String(result.stdout).trim())
  return Number.isFinite(pid) && pid > 0 ? pid : null
}

/** Best effort: start the unit when the state file is missing (Linux only). */
function ensureUnit(unit, verbose) {
  if (process.platform !== 'linux' || !hasSystemd(unit)) return false
  const result = spawnSync('systemctl', ['--user', 'start', unit], {
    encoding: 'utf8',
    env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}` },
  })
  if (verbose) log(`systemctl --user start ${unit} -> ${result.status ?? 'error'}`)
  return result.status === 0
}

/** Parent pid: /proc is authoritative on Linux, process.ppid everywhere. */
function parentPid() {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync('/proc/self/stat', 'utf8')
      const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return `proc:${tail[1]}`
    } catch {
      // fall through
    }
  }
  return `node:${process.ppid}`
}

/**
 * Wait until the state file names a usable, live instance.
 * @returns {Promise<{value: object, verified: boolean}|{error: string, code: number}>}
 */
async function resolveSnapshot(opts, file) {
  const deadline = Date.now() + opts.timeout * 1000
  let last = null
  let sawState = false
  let triedUnit = false
  for (;;) {
    let snapshot = null
    try {
      snapshot = readState(file)
    } catch (error) {
      // Unreadable (permissions, half-written rename) is worth retrying too.
      last = String(error.message)
      snapshot = null
    }
    if (snapshot !== null) {
      sawState = true
      if (snapshot.url !== '' && snapshot.token !== '') {
        if (!opts.probe) return { value: snapshot, verified: false }
        const answer = await probe(snapshot.url)
        if (answer.ok) return { value: snapshot, verified: true }
        if (answer.kind === 'stale' && opts.verbose) {
          log(`state file ${file} holds a token the listener rejects (HTTP ${answer.status}); waiting for a fresh one`)
        } else if (answer.kind === 'network' && opts.verbose) {
          log(`listener not reachable yet (${answer.code}); waiting`)
        }
        last = answer.kind === 'stale' ? 'stale token' : String(answer.code ?? answer.status ?? answer.kind)
      } else {
        last = 'state file lacks DSH_WEB_URL / DSH_WEB_TOKEN'
      }
    }
    if (Date.now() >= deadline) break
    if (!sawState && !triedUnit) {
      triedUnit = true
      ensureUnit(opts.unit, opts.verbose)
    }
    await sleep(STARTUP_POLL_MS)
  }
  const code = sawState ? 3 : 2
  const detail = last === null ? 'timed out' : last
  return { error: `no usable instance in ${file} within ${opts.timeout}s (${detail})`, code }
}

/** Render the DSH Go banner line. */
function banner(snapshot) {
  return `${BANNER_PREFIX}${snapshot.url}`
}

/** Hide the token in human-facing output (--check), the file itself stays as-is. */
function redact(text) {
  return String(text).replace(/([?&]token=)[^&\s]+/g, '$1***')
}

/** Watchdog: follow the instance and the SSH session. */
async function watch(opts, file, started) {
  const initialParent = parentPid()
  let failures = 0
  for (;;) {
    await sleep(opts.interval * 1000)
    if (parentPid() !== initialParent) {
      if (opts.verbose) log('parent changed (SSH session ended)')
      return 0
    }
    let snapshot
    try {
      snapshot = readState(file)
    } catch (error) {
      log(String(error.message))
      snapshot = null
    }
    if (snapshot !== null && snapshot.url !== '' && snapshot.url !== started.url) {
      if (opts.verbose) log('instance rotated (state file URL changed)')
      return 0
    }
    if (!opts.probe) continue
    const answer = await probe(started.url)
    if (answer.kind === 'stale') {
      if (opts.verbose) log('token rejected; instance rotated or stopped')
      return 0
    }
    if (answer.kind === 'network' || answer.kind === 'status') {
      failures += 1
      if (failures * opts.interval >= opts.timeout) {
        log(`listener unreachable for ${opts.timeout}s (${answer.code ?? answer.status})`)
        return 3
      }
    } else {
      failures = 0
    }
  }
}

/** --check: assertions on the state file, the probe and the banner format. */
async function runCheck(opts, file) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok })
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}\n`)
  }
  let snapshot = null
  let readError = ''
  try {
    snapshot = readState(file)
  } catch (error) {
    readError = String(error.message)
  }
  check('state file exists', snapshot !== null, readError)
  if (snapshot === null) return 1

  check('DSH_WEB_URL is http(s)', /^https?:\/\//.test(snapshot.url), snapshot.url === '' ? 'empty' : redact(snapshot.url))
  check('DSH_WEB_TOKEN is non-empty', snapshot.token !== '')
  check('DSH_WEB_PID is numeric', Number.isFinite(snapshot.pid) && snapshot.pid > 0, String(snapshot.pid))
  check('banner format matches dsh web', BANNER_RE.test(banner(snapshot)), redact(banner(snapshot)))

  const mainPid = systemdMainPid(opts.unit)
  if (mainPid !== null) {
    check('state PID is the systemd MainPID', mainPid === snapshot.pid, `file=${snapshot.pid} main=${mainPid}`)
  } else if (opts.verbose) {
    log('systemd not available for this platform/session; skipping MainPID assertion')
  }

  if (opts.probe) {
    const answer = await probe(snapshot.url)
    check('token accepted by the live listener', answer.ok, answer.ok ? `HTTP ${answer.status}` : String(answer.code ?? answer.status ?? answer.kind))
  } else {
    log('probe disabled by --no-probe')
  }
  return results.every((result) => result.ok) ? 0 : 1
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

  const file = opts.state === '' ? defaultStatePath() : opts.state
  if (opts.verbose) log(`state file: ${file}${opts.probe ? '' : ' (probe off)'}`)
  if (opts.verbose && opts.ignored.length > 0) log(`ignored dsh web flags: ${opts.ignored.join(' ')}`)

  if (opts.check) return runCheck(opts, file)

  const resolved = await resolveSnapshot(opts, file)
  if (resolved.error !== undefined) {
    log(resolved.error)
    return resolved.code
  }
  const { value, verified } = resolved

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({
      status: 'ok',
      url: value.url,
      token: value.token,
      port: value.port,
      pid: value.pid,
      updated: value.updated,
      file: value.file,
      verified,
    })}\n`)
  } else {
    process.stdout.write(`${banner(value)}\n`)
  }
  if (opts.once) return 0

  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
  return watch(opts, file, value)
}

process.exitCode = await main()
