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

import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Required Host services. */
export const inject = ['webServer', 'connection']

/** Directory holding this plugin's generated state (never the package dir). */
export function stateDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'dsh-web-access')
}

/** Path of the shell-sourceable state file. */
export function stateFile() {
  return join(stateDir(), 'token.env')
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
