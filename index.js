/**
 * Host half of the dsh-web-access bundle.
 *
 * Publishes this process's authenticated DSH Web login URL and launch token in
 * two forms:
 *
 *  1. an in-process HTTP route `/dsh-web-access` returning JSON, used by the
 *     Settings card (two QR codes, copy buttons);
 *  2. a shell-sourceable state file `$DSH_HOME/dsh-web-access/token.env`
 *     (0600), used by the `dsh-web-attach.sh` launcher so DSH Go's managed
 *     mode can read the CURRENT instance token without parsing logs.
 *
 * API basis (installed sources):
 * - webServer.register(route) / getOrigin(): @deepseek-ai/dsh-host-webserver
 * - connection.requestRejection(req) / authenticatedUrl(base):
 *   @deepseek-ai/dsh-client-connection
 *
 * The token is per-process: it changes whenever `dsh web` restarts. The state
 * file therefore carries the publishing PID; readers must reject a file whose
 * PID is not the instance they are about to connect to.
 */

import { chmodSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Required Host services. */
export const inject = ['webServer', 'connection']

/** Absolute path of this package (the launcher ships inside tools/). */
const packageRoot = dirname(fileURLToPath(import.meta.url))
const launcherPath = join(packageRoot, 'tools', 'dsh-web-url.mjs')

/** Directory holding this plugin's generated state (never the package dir). */
export function stateDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'dsh-web-access')
}

/** Path of the shell-sourceable state file. */
export function stateFile() {
  return join(stateDir(), 'token.env')
}

/** Quote one value for a cmd.exe command line. */
function quoteWin(path) {
  return `"${path}"`
}

/** Quote for POSIX shells (single quotes, `'\''` escape). */
function quotePosix(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/**
 * Quote for a command that may be typed or copied by hand: only when the value
 * contains a space. WSL entries in particular are entered on a phone keyboard
 * and single quotes are easy to lose, so keep them out of the way.
 */
function quoteIfNeeded(value) {
  return /\s/.test(value) ? quotePosix(value) : value
}

/** A Windows drive path as a WSL path, or null when it is not one. */
function toWslPath(winPath) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(winPath)
  if (match === null) return null
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`
}

/** dsh's on-demand node.exe below $DSH_HOME/dsh-runtimes, when downloaded. */
function runtimeNode(dshHome) {
  let entries
  try {
    entries = readdirSync(join(dshHome, 'dsh-runtimes'), { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(dshHome, 'dsh-runtimes', entry.name, 'dependencies', 'node', 'bin', 'node.exe')
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // not this one
    }
  }
  return null
}

/**
 * The launch command DSH Go should run, per endpoint.
 *
 * The plugin already knows every absolute path involved (the node that runs
 * dsh, this package's launcher, the dsh home), so the user copies a string
 * instead of composing one. On Windows the preferred interpreter is dsh's own
 * downloaded node.exe; Electron-as-node is the fallback because it needs
 * ELECTRON_RUN_AS_NODE, i.e. a cmd wrapper. When the package sits on a Windows
 * drive, a WSL variant is offered as well: WSL runs the same launcher through
 * Windows' node (interop) or through its own node.
 */
export function launchCommands() {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const result = {
    platform: process.platform,
    launcher: launcherPath,
    source: '',
    command: '',
    note: '',
    wsl: null,
  }

  if (process.platform === 'win32') {
    const node = runtimeNode(dshHome)
    if (node !== null) {
      result.source = 'dsh-runtimes'
      result.command = `${quoteWin(node)} ${quoteWin(launcherPath)}`
    } else {
      result.source = 'electron'
      result.command = `set "ELECTRON_RUN_AS_NODE=1" && ${quoteWin(process.execPath)} ${quoteWin(launcherPath)}`
      result.note = 'dsh 自带的 node.exe 还没下载，暂用 Electron-as-node（需要 cmd 设置环境变量）'
    }
    const wslScript = toWslPath(launcherPath)
    const wslExe = toWslPath(process.execPath)
    const wslNode = node === null ? null : toWslPath(node)
    // WSL commands are often typed or pasted by hand, and zsh eats unquoted
    // backslashes ("C:\Users" -> "C:Users"), so use forward slashes in the
    // Windows script path and quote only when a space makes it necessary.
    const winScriptForward = launcherPath.replaceAll('\\', '/')
    if (wslScript !== null && wslExe !== null) {
      result.wsl = {
        windowsNode: wslNode !== null
          ? `${wslNode} ${quoteIfNeeded(winScriptForward)}`
          : `ELECTRON_RUN_AS_NODE=1 ${wslExe} ${quoteIfNeeded(winScriptForward)}`,
        nativeNode: `node ${quoteIfNeeded(wslScript)}`,
      }
    }
  } else {
    result.source = 'process'
    result.command = `${quotePosix(process.execPath)} ${quotePosix(launcherPath)}`
  }
  return result
}

/** Quote one value for a `KEY='value'` line. */
function quote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/** Atomically replace the state file with the given snapshot. */
function writeState(snapshot) {
  const dir = stateDir()
  mkdirSync(dir, { recursive: true })
  const body = [
    '# dsh-web-access: generated state for the CURRENT dsh web instance.',
    '# Sourced by tools/dsh-web-attach.sh; do not edit by hand.',
    `DSH_WEB_PID=${snapshot.pid}`,
    `DSH_WEB_PORT=${snapshot.port}`,
    `DSH_WEB_URL=${quote(snapshot.url)}`,
    `DSH_WEB_TOKEN=${quote(snapshot.token)}`,
    `DSH_WEB_UPDATED=${quote(snapshot.updatedAt)}`,
    '',
  ].join('\n')
  const target = stateFile()
  const temp = `${target}.${String(process.pid)}.tmp`
  writeFileSync(temp, body, { mode: 0o600 })
  try {
    chmodSync(temp, 0o600)
  } catch {
    // best effort: the file is still created with mode 0600 above
  }
  renameSync(temp, target)
}

/**
 * Resolve the current origin, URL and token, then publish them.
 * @param ctx - Host plugin context.
 * @returns the published snapshot.
 */
function publish(ctx) {
  const origin = ctx.webServer.getOrigin()
  const url = ctx.connection.authenticatedUrl(origin)
  let token = ''
  let port = ''
  try {
    const parsed = new URL(url)
    token = parsed.searchParams.get('token') ?? ''
    port = parsed.port || new URL(origin).port
  } catch {
    throw new Error('cannot parse the authenticated URL')
  }
  if (token === '') throw new Error('authenticated URL carries no token')
  const snapshot = {
    pid: process.pid,
    port,
    url,
    token,
    updatedAt: new Date().toISOString(),
    file: stateFile(),
    launch: launchCommands(),
  }
  writeState(snapshot)
  return snapshot
}

/**
 * Register the JSON route and publish the state file, retrying until the
 * listener has an origin (the port is bound late in startup).
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  let snapshot

  const refresh = () => {
    try {
      snapshot = publish(ctx)
      return snapshot
    } catch (error) {
      ctx.logger?.('debug')?.(`[dsh-web-access] publish failed: ${String(error?.message ?? error)}`)
      return null
    }
  }

  // Startup retry: getOrigin() throws before the port is bound.
  let tries = 0
  const timer = setInterval(() => {
    tries += 1
    if (refresh() !== null || tries >= 120) clearInterval(timer)
  }, 500)
  timer.unref?.()

  ctx.effect(() => () => clearInterval(timer), 'dsh-web-access: publish timer')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-web-access',
    handler(req, res) {
      // Same fence as /api: untrusted authority 403, unauthenticated 401.
      const rejection = ctx.connection.requestRejection(req)
      if (rejection !== undefined) {
        res.writeHead(rejection)
        res.end()
        return
      }
      const current = refresh() ?? snapshot
      const body = current === undefined
        ? { status: 'error', error: 'the web listener has no origin yet' }
        : { status: 'ok', ...current }
      res.writeHead(current === undefined ? 503 : 200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    },
  }), 'dsh-web-access: /dsh-web-access route')
}
