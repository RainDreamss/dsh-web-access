/**
 * Host half of the dsh-web-access bundle.
 *
 * Publishes this process's authenticated DSH Web login URL and launch token in
 * two forms:
 *
 *  1. an in-process HTTP route `/dsh-web-access` returning JSON, used by the
 *     Settings section (URL/token/commands with copy buttons and QR codes);
 *  2. a shell-sourceable state file `$DSH_HOME/dsh-web-access/token.env`
 *     (0600), used by the `dsh-web-url.mjs` launcher so DSH Go's managed
 *     mode can read the CURRENT instance token without parsing logs.
 *
 * API basis (installed dsh 0.3.0 sources):
 * - webServer.register(route) / getOrigin(): @deepseek-ai/dsh-host-webserver
 * - the signed login URL is contributed by the token authentication provider
 *   through the `webserver/entry-url` event (the provider that replaced
 *   `connection.authenticatedUrl`, which 0.3.0 removed). Core resolves the URL
 *   the same way in @deepseek-ai/dsh-client-remote-connection (tokenLoginUrl).
 * - routes default to `auth: 'required'`; the plugin declares it explicitly
 *   because this route publishes the login token.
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
export const inject = ['webServer']

/** Absolute path of this package (the launcher ships inside tools/). */
const packageRoot = dirname(fileURLToPath(import.meta.url))
const launcherPath = join(packageRoot, 'tools', 'dsh-web-url.mjs')

/**
 * Best-effort failure logging.
 *
 * Every call here happens on a failure path, including the catch that runs when
 * publishing fails. dsh 0.3.0 reshaped `ctx.logger` from a callable into an
 * object, and the old call form threw a TypeError from inside that catch,
 * escaping the host's timer and taking the whole process down. Logging must
 * never be the thing that crashes the host, so this helper swallows its own
 * failures and always leaves a console trace.
 * @param ctx - Host plugin context (may itself be partially broken).
 * @param message - diagnostic line.
 */
export function logFailure(ctx, message) {
  try {
    const logger = ctx?.logger
    if (typeof logger?.debug === 'function') logger.debug(message)
    else if (typeof logger === 'function') logger.call(ctx, 'debug', message)
  } catch {
    // Logging is best effort only; never let it escape.
  }
  try {
    console.error(message)
  } catch {
    // Nothing left to try.
  }
}

/**
 * Run one callback we hand to the host (timer tick, route handler, apply) so a
 * throw can never escape into the host's event loop.
 * @param ctx - Host plugin context.
 * @param label - what failed, for the diagnostic.
 * @param fn - the callback body.
 * @returns the callback's value, or undefined after a caught failure.
 */
function guard(ctx, label, fn) {
  try {
    return fn()
  } catch (error) {
    logFailure(ctx, `[dsh-web-access] ${label} failed: ${String(error?.message ?? error)}`)
    return undefined
  }
}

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
 * @returns the platform, launcher path, interpreter source and command strings.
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
    '# Read by tools/dsh-web-url.mjs; do not edit by hand.',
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

/** Whether one collected entry carries the login token. */
function carriesToken(entry) {
  if (typeof entry?.url !== 'string') return false
  try {
    return new URL(entry.url).searchParams.has('token')
  } catch {
    return false
  }
}

/**
 * Resolve the signed login URL of this instance.
 *
 * dsh 0.3.0 removed `connection.authenticatedUrl`; the token authentication
 * provider contributes the signature through `webserver/entry-url`, the same
 * event the CLI prints from. Core's own remote-connection resolves the URL by
 * emitting that event into a local array and picking the entry whose URL
 * carries exactly one token parameter, so this follows the same contract.
 * @param ctx - Host plugin context.
 * @returns the login URL carrying the process launch token.
 * @throws when no provider has contributed a token entry yet.
 */
export function currentLoginUrl(ctx) {
  const origin = ctx.webServer.getOrigin()
  const entries = []
  try {
    // Subject-addressed like every webserver/* event: the WebServer is the
    // dispatch subject. A listener may throw after appending; keep what we got.
    ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries)
  } catch {
    // fall through: entries collected before the throw are still usable
  }
  const entry = entries.find(carriesToken)
  if (entry === undefined) {
    throw new Error('no login URL carrying a token yet (is the token authentication provider mounted?)')
  }
  return entry.url
}

/**
 * Resolve the current origin, URL and token, then publish them.
 * @param ctx - Host plugin context.
 * @returns the published snapshot.
 */
function publish(ctx) {
  const url = currentLoginUrl(ctx)
  let token = ''
  let port = ''
  try {
    const parsed = new URL(url)
    token = parsed.searchParams.get('token') ?? ''
    port = parsed.port || new URL(ctx.webServer.getOrigin()).port
  } catch {
    throw new Error('cannot parse the login URL')
  }
  if (token === '') throw new Error('the login URL carries no token')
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
 * Build the route handler. It never throws: a failure answers 500 (or is
 * swallowed when the socket is gone) instead of escaping into the host.
 * @param ctx - Host plugin context.
 * @param refresh - publish-and-cache helper.
 * @param getSnapshot - last good snapshot, if any.
 * @returns the route handler.
 */
function routeHandler(ctx, refresh, getSnapshot) {
  return (req, res) => {
    try {
      const current = refresh() ?? getSnapshot()
      const body = current === undefined
        ? { status: 'error', error: 'the web listener has no origin yet' }
        : { status: 'ok', ...current }
      if (res.headersSent) return
      res.writeHead(current === undefined ? 503 : 200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    } catch (error) {
      logFailure(ctx, `[dsh-web-access] route failed: ${String(error?.message ?? error)}`)
      try {
        if (!res.headersSent) {
          res.writeHead(500, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify({ status: 'error', error: 'internal error' }))
        }
      } catch {
        // The socket is gone; nothing left to answer.
      }
    }
  }
}

/**
 * Register the JSON route and publish the state file, retrying until the
 * listener has an origin and the token provider has contributed its URL.
 * @param ctx - Host plugin context.
 */
function start(ctx) {
  let snapshot
  let lastFailure = ''
  const noteFailure = (message) => {
    if (message === lastFailure) return
    lastFailure = message
    logFailure(ctx, message)
  }

  const refresh = () => {
    try {
      snapshot = publish(ctx)
      return snapshot
    } catch (error) {
      noteFailure(`[dsh-web-access] publish failed: ${String(error?.message ?? error)}`)
      return null
    }
  }

  // Startup retry: getOrigin() throws before the port is bound, and the token
  // provider contributes its entry URL only after it activates.
  let tries = 0
  const timer = setInterval(() => {
    guard(ctx, 'publish timer', () => {
      tries += 1
      if (refresh() !== null || tries >= 120) clearInterval(timer)
    })
  }, 500)
  timer.unref?.()

  ctx.effect(() => () => clearInterval(timer), 'dsh-web-access: publish timer')

  // This route publishes the login token. dsh 0.3.0 makes every route require
  // authentication by default (401 for no credential, 403 for an untrusted
  // authority); declare it explicitly so a future default change cannot expose
  // the token.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-web-access',
    auth: 'required',
    handler: routeHandler(ctx, refresh, () => snapshot),
  }), 'dsh-web-access: /dsh-web-access route')
}

/**
 * Plugin entry: a failure here is logged and swallowed, never thrown into the
 * host's startup path.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  guard(ctx, 'apply', () => start(ctx))
}
