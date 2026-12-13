// Proves the Host half cannot take the host down.
//
// The 2026-12 dsh 0.3.0 crash was a TypeError thrown from the plugin's catch
// block (a removed logger call form) that escaped a setInterval callback and
// killed the process. This harness drives the real index.js with a fake Host
// context whose logger, origin and URL provider are deliberately broken, and
// asserts that nothing escapes: no uncaught exception, no unhandled rejection,
// no state file on failure, and a clean publication on the happy path.
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const failures = []
const uncaught = []
process.on('uncaughtException', (error) => { uncaught.push(error) })
process.on('unhandledRejection', (error) => { uncaught.push(error) })

function check(condition, label) {
  if (condition) console.log(`ok   ${label}`)
  else { console.log(`FAIL ${label}`); failures.push(label) }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A fake Host context; every part can be broken on purpose. */
function fakeContext({ emitEntry = true, origin = 'http://127.0.0.1:3999', loggerThrows = true } = {}) {
  const routes = []
  const disposers = []
  const ctx = {
    logger: loggerThrows ? { debug() { throw new Error('logger exploded') } } : undefined,
    webServer: {
      getOrigin() {
        if (origin === null) throw new Error('origin not bound yet')
        return origin
      },
      register(route) { routes.push(route); return () => {} },
    },
    emit(_subject, event, baseUrl, entries) {
      if (event !== 'webserver/entry-url') throw new Error(`unexpected event ${event}`)
      if (emitEntry) entries.push({ label: 'dsh web', url: `${baseUrl}/?token=TESTTOKEN`, open: true })
    },
    effect(fn, _label) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  return { ctx, routes, disposers }
}

const home = mkdtempSync(join(tmpdir(), 'dsh-web-access-test-'))
process.env.DSH_HOME = home

// 1. Happy path: publication happens even though logger.debug throws.
{
  const { ctx, routes } = fakeContext()
  apply(ctx)
  await sleep(700)
  const file = join(home, 'dsh-web-access', 'token.env')
  check(existsSync(file), 'happy path: state file written')
  if (existsSync(file)) {
    const body = readFileSync(file, 'utf8')
    check(body.includes("DSH_WEB_TOKEN='TESTTOKEN'"), 'happy path: token published')
    check(body.includes(`DSH_WEB_PID=${String(process.pid)}`), 'happy path: pid published')
  }
  check(routes.length === 1 && routes[0].path === '/dsh-web-access', 'route registered')
  check(routes[0]?.auth === 'required', 'route requires authentication')
  check(typeof routes[0]?.handler === 'function', 'route handler registered')
}

// 2. Broken URL provider: publication keeps failing, the host keeps running.
{
  rmSync(join(home, 'dsh-web-access'), { recursive: true, force: true })
  const { ctx, disposers } = fakeContext({ emitEntry: false })
  apply(ctx)
  await sleep(700)
  check(!existsSync(join(home, 'dsh-web-access', 'token.env')), 'broken provider: no state file')
  check(uncaught.length === 0, 'broken provider: nothing escaped')
  for (const dispose of disposers) dispose()
}

// 3. Route handler answers instead of throwing, even when publishing fails.
{
  const { ctx, routes } = fakeContext({ emitEntry: false })
  apply(ctx)
  await sleep(50)
  const route = routes[routes.length - 1]
  let status = 0
  let body = ''
  route.handler({}, {
    headersSent: false,
    writeHead(code) { status = code },
    end(payload) { body = String(payload) },
  })
  check(status === 503, 'handler with failing publish answers 503')
  check(body.includes('"status":"error"'), 'handler failure body is JSON')
  check(uncaught.length === 0, 'handler: nothing escaped')
}

// 4. Origin never bound: the timer guard swallows it.
{
  const { ctx, disposers } = fakeContext({ origin: null })
  apply(ctx)
  await sleep(700)
  check(uncaught.length === 0, 'unbound origin: nothing escaped')
  for (const dispose of disposers) dispose()
}

rmSync(home, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} assertion(s) failed`)
  process.exit(1)
}
console.log('\nall host-plugin assertions passed')
