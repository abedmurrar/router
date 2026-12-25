'use strict'

// The fork must behave exactly as router 2.3.0 does. `reference` is the npm
// package itself, installed as router-2.3.0, on the same debug, depd,
// is-promise, parseurl and path-to-regexp.
//
// Each case is a random program, run twice, once with each module:
//
//   * The routers it builds: Router() with or without `new`, with random
//     options (caseSensitive, mergeParams, strict, including values that are
//     not booleans, and options that are not objects); router.use() with and
//     without a path, router[method](), router.route(path)[method]() and
//     router.all(), router.param(), routers mounted in routers, and nested
//     arrays of handlers. Paths are strings with parameters, optional parts
//     `{...}`, wildcards `*name`, escapes and invalid syntax, RegExps (with
//     flags, groups and named groups), arrays of them, and values that are
//     not paths. Every call that throws is recorded (class, message, code,
//     status), and what was registered is compared: the layers' own keys,
//     names, paths and routes, the params, and listRoutes().
//   * The handlers: request handlers of every arity, error handlers (four
//     arguments), and parameter callbacks, which call next() with nothing, a
//     falsy value, 'route', 'router' or an error, throw, return rejected or
//     resolved promises and Promise-like objects, call next later, call it
//     twice, rewrite req.url or req.params, or respond. Each call records
//     what it saw: req.url, req.baseUrl, req.originalUrl, req.params (with
//     its prototype), req.route, req.next and the matched route pattern the
//     router keeps on the request, and the error or parameter it was given,
//     in the order of the calls.
//   * The requests, through each router: methods (with HEAD and OPTIONS for
//     the automatic HEAD and OPTIONS answers), paths with encodings,
//     malformed `%`, trailing and repeated slashes, case variations, a
//     query, and absolute URLs. Sent straight to router(req, res, done) with
//     plain request and response objects (fast, and allows methods and URLs
//     HTTP doesn't), or on real HTTP servers with finalhandler as the final
//     handler. Compared: the handler calls, done()'s calls and arguments and
//     what the router put back on the request, the response (status,
//     headers but Date, body), and with a subscriber on the
//     `express.router.request` TracingChannel, the events it publishes.
//
// Also compared: depd's deprecation messages, the exports (names, lengths and
// property descriptors of Router, Route, Layer and their prototypes, and of
// the lib modules), and the names `import` sees for every file.
//
// fast-check picks the cases with a fixed seed (PROPERTY_SEED to change it;
// PROPERTY_RUNS for the number of runs), so every run checks the same ones.

const { after, before, describe, it } = require('node:test')
const assert = require('node:assert')
const { execFileSync } = require('node:child_process')
const dc = require('node:diagnostics_channel')
const http = require('node:http')
const path = require('node:path')
const { inspect, isDeepStrictEqual } = require('node:util')
const fc = require('fast-check')
const finalhandler = require('finalhandler')

const SEED = Number(process.env.PROPERTY_SEED) || 2300
const RUNS = Number(process.env.PROPERTY_RUNS) || 1000

const fork = {
  name: 'fork',
  Router: require('..'),
  Layer: require('../lib/layer'),
  Route: require('../lib/route'),
  symbols: require('../lib/symbols'),
  tracing: require('../lib/tracing'),
  param: require('../lib/param')
}
const reference = {
  name: 'router 2.3.0',
  Router: require('router-2.3.0'),
  Layer: require('router-2.3.0/lib/layer'),
  Route: require('router-2.3.0/lib/route'),
  symbols: require('router-2.3.0/lib/symbols'),
  tracing: require('router-2.3.0/lib/tracing'),
  param: require('router-2.3.0/lib/param')
}

// --- describing values -------------------------------------------------------

// A router is a function, and a path array with a function in it gives
// path-to-regexp the function's source text, which its error message quotes
// (with the index of the character it stopped at). The text of the router
// function is the one thing compiling changes (its layout), so messages are
// compared with it taken out.
const ROUTER_SOURCES = [fork, reference].map((lib) => String(lib.Router()))

function normalize(message) {
  for (const source of ROUTER_SOURCES) {
    if (message.includes(source)) {
      message = message
        .split(source)
        .join('<router>')
        .replace(/ at index \d+/, ' at index <n>')
    }
  }
  return message
}

// A value as plain data, so that each module's objects (its errors, its
// routes, its functions) compare by what they hold
function show(value, ids) {
  if (value === undefined) return { undefined: true }
  if (value === null) return { null: true }
  if (value instanceof Error) {
    return {
      class: value.constructor.name,
      name: value.name,
      message: typeof value.message === 'string' ? normalize(value.message) : value.message,
      status: value.status,
      statusCode: value.statusCode,
      code: value.code,
      expose: value.expose
    }
  }
  if (value instanceof RegExp) return { regexp: String(value) }
  if (typeof value === 'function') {
    if (ids?.has(value)) return { handler: ids.get(value) }
    return { function: value.name, length: value.length }
  }
  if (typeof value === 'symbol') return { symbol: value.description }
  if (Array.isArray(value)) return { array: value.map((v) => show(v, ids)) }
  if (typeof value === 'object') return { object: Object.prototype.toString.call(value), keys: Object.keys(value) }
  return { [typeof value]: value }
}

function showParams(params) {
  if (typeof params !== 'object' || params === null) return show(params)
  const proto = Object.getPrototypeOf(params)
  return {
    proto: proto === null ? 'null' : proto === Object.prototype ? 'Object' : 'other',
    entries: Reflect.ownKeys(params).map((key) => [String(key), show(params[key])])
  }
}

function showPath(p) {
  if (typeof p === 'string') return p
  if (p instanceof RegExp) return { regexp: String(p) }
  if (Array.isArray(p)) return p.map(showPath)
  return show(p)
}

function showRoute(route) {
  return { path: showPath(route.path), methods: Object.keys(route.methods), stack: route.stack.length }
}

// What a handler sees on the request
function snap(req, lib) {
  return {
    method: req.method,
    url: req.url,
    baseUrl: req.baseUrl,
    originalUrl: req.originalUrl,
    params: showParams(req.params),
    route: req.route ? showRoute(req.route) : undefined,
    next: typeof req.next,
    pattern: showPath(req[lib.symbols.matchedRoute])
  }
}

// What the router left on the request: the same, and its symbol-keyed state
function snapAfter(req, lib) {
  return {
    ...snap(req, lib),
    symbols: Object.getOwnPropertySymbols(req).map((sym) => {
      const value = req[sym]
      return [sym.description, value instanceof Set ? [...value].map((v) => show(v)) : showPath(value)]
    })
  }
}

// --- building a program ------------------------------------------------------

const NO_PATH = { none: true }

function makeError(id, kind) {
  if (kind === 'type') return new TypeError('type error ' + id)
  if (kind === 'status') {
    const err = new Error('forbidden ' + id)
    err.status = 403
    return err
  }
  return new Error('error ' + id)
}

function respond(res, id, status) {
  res.statusCode = status || 200
  res.setHeader('X-Handler', String(id))
  res.end('handler ' + id)
}

function withArity(arity, body) {
  switch (arity) {
    case 0:
      return function () {
        return body(arguments)
      }
    case 1:
      return function (_a) {
        return body(arguments)
      }
    case 2:
      return function (_a, _b) {
        return body(arguments)
      }
    case 3:
      return function (_a, _b, _c) {
        return body(arguments)
      }
    case 4:
      return function (_a, _b, _c, _d) {
        return body(arguments)
      }
    default:
      return function (_a, _b, _c, _d, _e) {
        return body(arguments)
      }
  }
}

// What a request handler (or a parameter callback) does once it has recorded
// its call
function act(spec, id, req, res, next) {
  switch (spec.action) {
    case 'next':
      return next()
    case 'nextValue':
      return next(spec.value)
    case 'route':
      return next('route')
    case 'router':
      return next('router')
    case 'error':
      return next(makeError(id, spec.error))
    case 'string':
      return next('failed ' + id)
    case 'throw':
      throw makeError(id, spec.error)
    case 'throwValue':
      throw spec.value
    case 'reject':
      return Promise.reject(makeError(id, spec.error))
    case 'rejectValue':
      return Promise.reject(spec.value)
    case 'resolve':
      next()
      return Promise.resolve(id)
    case 'async':
      setImmediate(next)
      return undefined
    case 'asyncError':
      setImmediate(() => next(makeError(id, spec.error)))
      return undefined
    case 'respond':
      return respond(res, id, spec.status)
    case 'respondNext':
      respond(res, id, spec.status)
      return next()
    case 'thenable':
      next()
      return {
        then(resolve) {
          resolve(id)
        }
      }
    case 'thenableReject':
      return {
        then(_resolve, reject) {
          reject(makeError(id, spec.error))
        }
      }
    case 'thenableThrow':
      return {
        then() {
          throw makeError(id, spec.error)
        }
      }
    case 'twice':
      next()
      return next()
    case 'rewrite':
      req.url = spec.url
      return next()
    case 'upper':
      // a parameter callback that changes the parameter
      req.params[spec.name] = String(req.params[spec.name]).toUpperCase()
      return next()
    default:
      throw new Error('unknown action ' + spec.action)
  }
}

// What an error handler does once it has recorded its call
function actOnError(spec, id, err, req, res, next) {
  switch (spec.action) {
    case 'pass':
      return next(err)
    case 'recover':
      return next()
    case 'replace':
      return next(makeError(id, spec.error))
    case 'route':
      return next('route')
    case 'router':
      return next('router')
    case 'respond':
      return respond(res, id, 500)
    case 'throw':
      throw makeError(id, spec.error)
    case 'reject':
      return Promise.reject(makeError(id, spec.error))
    case 'rejectValue':
      return Promise.reject(spec.value)
    case 'resolve':
      next()
      return Promise.resolve(id)
    default:
      throw new Error('unknown action ' + spec.action)
  }
}

function makeHandler(spec, ctx) {
  const id = ctx.nextId++
  const fn = withArity(spec.arity, function (args) {
    if (spec.arity === 4) {
      const [err, req, res, next] = args
      ctx.log.push(['error', id, show(err), snap(req, ctx.lib)])
      return actOnError(spec, id, err, req, res, next)
    }
    const [req, res, next] = args
    ctx.log.push(['handle', id, args.length, snap(req, ctx.lib)])
    return act(spec, id, req, res, next)
  })
  if (spec.named) Object.defineProperty(fn, 'name', { value: 'handler' + id })
  ctx.ids.set(fn, id)
  return fn
}

function makeParamCallback(spec, ctx) {
  const id = ctx.nextId++
  const fn = function (req, res, next, value, name) {
    ctx.log.push(['param', id, show(value), show(name), arguments.length, snap(req, ctx.lib)])
    return act({ ...spec, name }, id, req, res, next)
  }
  ctx.ids.set(fn, id)
  return fn
}

function makePath(spec) {
  switch (spec.kind) {
    case 'string':
      return spec.value
    case 'regexp':
      // a new RegExp for each module, since `g` and `y` keep state
      return new RegExp(spec.source, spec.flags)
    case 'array':
      return spec.items.map(makePath)
    default:
      return spec.value
  }
}

function makeHandlerArg(spec, ctx) {
  if (Array.isArray(spec)) return spec.map((s) => makeHandlerArg(s, ctx))
  switch (spec.kind) {
    case 'handler':
      return makeHandler(spec, ctx)
    case 'router':
      return buildRouter(spec.program, ctx)
    default:
      return spec.value
  }
}

function buildRouter(program, ctx) {
  const options = program.options
  const router = program.construct === 'new' ? new ctx.lib.Router(options) : ctx.lib.Router(options)
  ctx.ids.set(router, 'router ' + ctx.nextId++)
  program.ops.forEach((op, index) => {
    try {
      switch (op.kind) {
        case 'use': {
          const handlers = op.handlers.map((h) => makeHandlerArg(h, ctx))
          ctx.log.push([
            'use',
            index,
            router.use(...(op.path === NO_PATH ? [] : [makePath(op.path)]), ...handlers) === router
          ])
          break
        }
        case 'verb': {
          const handlers = op.handlers.map((h) => makeHandlerArg(h, ctx))
          ctx.log.push(['verb', index, router[op.method](makePath(op.path), ...handlers) === router])
          break
        }
        case 'route': {
          const route = router.route(makePath(op.path))
          ctx.log.push(['route', index, route instanceof ctx.lib.Route])
          for (const link of op.chain) {
            const handlers = link.handlers.map((h) => makeHandlerArg(h, ctx))
            ctx.log.push(['link', link.method, route[link.method](...handlers) === route])
          }
          break
        }
        case 'many': {
          // more handlers than the router's and the route's synchronous limit (100)
          const handlers = []
          for (let i = 0; i < op.count; i++) handlers.push(makeHandler({ arity: 3, named: false, action: 'next' }, ctx))
          if (op.on === 'use') router.use(handlers)
          else router.route(makePath(op.path)).all(handlers)
          ctx.log.push(['many', index, op.on, op.count])
          break
        }
        case 'param': {
          const fn = op.fn.kind === 'param' ? makeParamCallback(op.fn, ctx) : op.fn.value
          ctx.log.push(['param', index, router.param(op.name, fn) === router])
          break
        }
      }
    } catch (err) {
      ctx.log.push(['threw', index, op.kind, show(err)])
    }
  })
  return router
}

// What was registered
function showRouter(router, ids, depth = 0) {
  return {
    keys: Object.getOwnPropertyNames(router),
    options: [router.caseSensitive, router.mergeParams, router.strict].map((v) => show(v)),
    params: Object.keys(router.params).map((name) => [name, router.params[name].map((fn) => show(fn, ids))]),
    stack: router.stack.map((layer) => ({
      keys: Object.keys(layer),
      name: layer.name,
      slash: layer.slash,
      rawPath: showPath(layer.rawPath),
      matchers: layer.matchers.length,
      route: layer.route ? showRoute(layer.route) : show(layer.route),
      routeStack: layer.route
        ? layer.route.stack.map((l) => ({ keys: Object.keys(l), method: l.method, handle: show(l.handle, ids) }))
        : undefined,
      handle: layer.route ? show(layer.handle) : show(layer.handle, ids),
      mounted: depth < 3 && Array.isArray(layer.handle.stack) ? showRouter(layer.handle, ids, depth + 1) : undefined
    })),
    routes: router.listRoutes().map((r) => ({
      keys: Object.keys(r),
      path: showPath(r.path),
      methods: r.methods,
      router: show(r.router, ids)
    }))
  }
}

// --- running requests --------------------------------------------------------

// Deprecations: depd emits them as `deprecation` events when there is a
// listener (and prints them otherwise), once per place they come from
let deprecations = []
process.on('deprecation', function (err) {
  deprecations.push([err.namespace, err.message])
})

// Tracing: both modules publish on the same channel
const channel = dc.tracingChannel('express.router.request')

function subscriber(ctx, current) {
  const record = (phase) =>
    function (event) {
      ctx.trace.push([
        phase,
        show(event.handler, ctx.ids),
        event.layer?.name,
        showPath(event.route),
        event.param,
        'error' in event ? show(event.error) : '-',
        'result' in event ? show(event.result) : '-',
        event.errorHandler,
        'incomingError' in event ? show(event.incomingError) : '-',
        event.req === current.req,
        event.res === current.res
      ])
    }
  return {
    start: record('start'),
    end: record('end'),
    asyncStart: record('asyncStart'),
    asyncEnd: record('asyncEnd'),
    error: record('error')
  }
}

const immediate = () => new Promise((resolve) => setImmediate(resolve))

// Wait until nothing more is recorded, so late calls (a second next(), a
// promise that rejects after a response) are part of the observation
async function settle(count) {
  let last = -1
  let stable = 0
  for (let i = 0; i < 200 && stable < 3; i++) {
    await immediate()
    const n = count()
    if (n === last) {
      stable++
    } else {
      stable = 0
      last = n
    }
  }
}

function fakeResponse(onEnd) {
  const headers = Object.create(null)
  const res = {
    statusCode: 200,
    headersSent: false,
    events: [],
    setHeader(name, value) {
      if (this.headersSent) {
        const err = new Error('Cannot set headers after they are sent to the client')
        err.code = 'ERR_HTTP_HEADERS_SENT'
        throw err
      }
      this.events.push(['setHeader', name, typeof value, String(value)])
      headers[name.toLowerCase()] = value
      return this
    },
    getHeader(name) {
      return headers[name.toLowerCase()]
    },
    end(body) {
      this.events.push(['end', this.statusCode, body === undefined ? undefined : String(body)])
      this.headersSent = true
      onEnd()
      return this
    }
  }
  return res
}

// A request straight through router(req, res, done)
function direct(lib, router, request, ctx, traced) {
  return new Promise((resolve) => {
    const req = { method: request.method, url: request.url, headers: {}, ...structuredClone(request.preset) }
    const current = { req, res: null }
    const result = { done: [] }
    let finished = false
    let timer = null
    const res = fakeResponse(finish)
    current.res = res
    const sub = traced ? subscriber(ctx, current) : null
    if (sub) channel.subscribe(sub)

    function finish() {
      if (finished) return
      finished = true
      clearTimeout(timer)
      settle(() => ctx.log.length + ctx.trace.length + result.done.length + res.events.length).then(() => {
        if (sub) channel.unsubscribe(sub)
        result.res = res.events
        result.calls = ctx.log.splice(0)
        result.trace = ctx.trace.splice(0)
        result.after = snapAfter(req, lib)
        resolve(result)
      })
    }

    timer = setTimeout(() => {
      result.hang = true
      finish()
    }, 2000)

    try {
      router(req, res, function done(err) {
        result.done.push({ args: arguments.length, err: show(err), req: snapAfter(req, lib) })
        finish()
      })
    } catch (err) {
      result.threw = show(err)
      finish()
    }
  })
}

// One server per module; each request carries the case's router in
// `current`, set just before it is sent
const servers = new Map()
const current = new Map()

before(async function () {
  for (const lib of [fork, reference]) {
    const server = http.createServer(function (req, res) {
      current.get(lib)(req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.set(lib, server)
  }
})

after(function () {
  for (const server of servers.values()) server.close()
})

// A request on a real HTTP server, with finalhandler as the final handler
function overHttp(lib, router, request, ctx, traced) {
  return new Promise((resolve, reject) => {
    const result = { done: [] }
    const state = { req: null, res: null }
    const sub = traced ? subscriber(ctx, state) : null
    current.set(lib, function (req, res) {
      state.req = req
      state.res = res
      if (sub) channel.subscribe(sub)
      router(req, res, function done(err) {
        result.done.push({ args: arguments.length, err: show(err), req: snapAfter(req, lib), sent: res.headersSent })
        if (!res.headersSent) finalhandler(req, res, { env: 'production' })(err)
      })
    })
    const { port } = servers.get(lib).address()
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: request.method,
        path: request.url,
        agent: false,
        headers: { connection: 'close' }
      },
      function (res) {
        const chunks = []
        res.setEncoding('latin1')
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const headers = { ...res.headers }
          delete headers.date
          delete headers.connection
          delete headers['keep-alive']
          result.res = { status: res.statusCode, headers, body: chunks.join('') }
          settle(() => ctx.log.length + ctx.trace.length + result.done.length).then(() => {
            if (sub) channel.unsubscribe(sub)
            result.calls = ctx.log.splice(0)
            result.trace = ctx.trace.splice(0)
            resolve(result)
          })
        })
      }
    )
    req.setTimeout(5000, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

async function observe(lib, kase, send) {
  const ctx = { lib, log: [], trace: [], nextId: 0, ids: new Map() }
  deprecations = []
  const observation = {}
  try {
    const router = buildRouter(kase.program, ctx)
    observation.build = ctx.log.splice(0)
    observation.router = showRouter(router, ctx.ids)
    observation.requests = []
    for (const request of kase.requests) {
      observation.requests.push(await send(lib, router, request, ctx, kase.traced))
    }
  } catch (err) {
    observation.threw = show(err)
  }
  observation.deprecations = deprecations
  return observation
}

// The first place two observations differ, as a path and the two values.
// assert.deepStrictEqual() would say the same, but its diff of two large
// observations can take minutes, and blocks while it does.
function difference(a, b, at = '') {
  if (isDeepStrictEqual(a, b)) return null
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return { at, ours: a, theirs: b }
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
  if (!isDeepStrictEqual(Object.keys(a), Object.keys(b))) return { at, ours: a, theirs: b }
  for (const key of keys) {
    const found = difference(a[key], b[key], at + (Array.isArray(a) ? '[' + key + ']' : '.' + key))
    if (found) return found
  }
  return { at, ours: a, theirs: b }
}

function assertSame(ours, theirs) {
  const found = difference(ours, theirs)
  if (!found) return
  const text = (value) => inspect(value, { depth: 6, breakLength: 120 })
  throw new assert.AssertionError({
    message:
      'the fork differs from router 2.3.0 at ' +
      (found.at || 'the top') +
      ':\n' +
      text(found.ours) +
      '\n!==\n' +
      text(found.theirs),
    actual: found.ours,
    expected: found.theirs,
    operator: 'deepStrictEqual'
  })
}

async function same(kase, send) {
  const ours = await observe(fork, kase, send)
  const theirs = await observe(reference, kase, send)
  assertSame(ours, theirs)
}

// --- the cases ---------------------------------------------------------------

const errorKind = fc.constantFrom('plain', 'type', 'status')
const falsy = fc.constantFrom(undefined, null, false, 0, '')
const thrownValue = fc.constantFrom('route', 'router', 0, '', undefined, 'thrown string', 42)

const requestAction = fc.oneof(
  { weight: 8, arbitrary: fc.record({ action: fc.constant('next') }) },
  { weight: 2, arbitrary: fc.record({ action: fc.constant('nextValue'), value: falsy }) },
  { weight: 3, arbitrary: fc.record({ action: fc.constant('route') }) },
  { weight: 2, arbitrary: fc.record({ action: fc.constant('router') }) },
  { weight: 3, arbitrary: fc.record({ action: fc.constant('error'), error: errorKind }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('string') }) },
  { weight: 2, arbitrary: fc.record({ action: fc.constant('throw'), error: errorKind }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('throwValue'), value: thrownValue }) },
  { weight: 2, arbitrary: fc.record({ action: fc.constant('reject'), error: errorKind }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('rejectValue'), value: falsy }) },
  { weight: 2, arbitrary: fc.record({ action: fc.constant('resolve') }) },
  { weight: 2, arbitrary: fc.record({ action: fc.constant('async') }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('asyncError'), error: errorKind }) },
  { weight: 4, arbitrary: fc.record({ action: fc.constant('respond'), status: fc.constantFrom(200, 201, 404) }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('respondNext'), status: fc.constantFrom(200, 202) }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('thenable') }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('thenableReject'), error: errorKind }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('thenableThrow'), error: errorKind }) },
  { weight: 1, arbitrary: fc.record({ action: fc.constant('twice') }) },
  {
    weight: 2,
    arbitrary: fc.record({
      action: fc.constant('rewrite'),
      url: fc.constantFrom('/', '/x', '', 'x', '/?q=1', '/a/b/', '//x', 'http://example.com/x')
    })
  }
)

const errorAction = fc.oneof(
  fc.record({ action: fc.constantFrom('pass', 'pass', 'recover', 'route', 'router', 'respond', 'respond', 'resolve') }),
  fc.record({ action: fc.constantFrom('replace', 'throw', 'reject'), error: errorKind }),
  fc.record({ action: fc.constant('rejectValue'), value: falsy })
)

const handler = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .record({ arity: fc.constantFrom(3, 3, 3, 2, 1, 0), named: fc.boolean(), behaviour: requestAction })
      .map(({ behaviour, ...rest }) => ({ kind: 'handler', ...rest, ...behaviour }))
  },
  {
    weight: 2,
    arbitrary: fc
      .record({ named: fc.boolean(), behaviour: errorAction })
      .map(({ behaviour, ...rest }) => ({ kind: 'handler', arity: 4, ...rest, ...behaviour }))
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'handler', arity: 5, named: false, action: 'next' }) }
)

const paramCallback = fc.oneof(
  {
    weight: 12,
    arbitrary: requestAction
      .filter((a) => a.action !== 'rewrite' && a.action !== 'twice')
      .map((a) => ({ kind: 'param', ...a }))
  },
  { weight: 4, arbitrary: fc.constant({ kind: 'param', action: 'upper' }) },
  { weight: 1, arbitrary: fc.constantFrom(undefined, null, 'not a function', 42).map((value) => ({ value })) }
)

// Path tokens, and how a request path can match each (none for the ones
// path-to-regexp rejects)
const TOKENS = {
  '/a': ['/a', '/A'],
  '/b': ['/b'],
  '/users': ['/users', '/users/'],
  '/:id': ['/1', '/x%20y', '/%zz'],
  '/:name': ['/a', '/B'],
  '/*rest': ['/a/b', '/1', '/%E2%98%83/x'],
  '{/:opt}': ['', '/o'],
  '/a{/:x}': ['/a', '/a/1'],
  '{/b}': ['/b', ''],
  '/:a-:b': ['/x-y'],
  '/:id.json': ['/1.json'],
  '/': ['/', ''],
  '/A': ['/A', '/a'],
  '/x-y': ['/x-y'],
  '': [''],
  '/\\:lit': ['/:lit'],
  '/%61': ['/%61', '/a'],
  '/sn%C3%B6w': ['/sn%C3%B6w'],
  '/a/': ['/a/', '/a'],
  '/1': ['/1'],
  '/:': [],
  '/(': [],
  '/*': [],
  '/?': [],
  '/a)': []
}

const REGEXPS = {
  '^\\/a': ['/a', '/ab/c'],
  '^\\/(\\d+)': ['/42', '/1/x'],
  '\\/b$': ['/a/b', '/B'],
  '^\\/(?<id>\\w+)\\/?$': ['/abc', '/x%20y'],
  '^\\/(?:x|y)(\\d)?': ['/x1', '/y'],
  '.*': ['/anything'],
  '^\\/users\\/([^/]+)(?:\\/(.*))?$': ['/users/1/a/b', '/users/%zz'],
  '^\\/(a)?': ['/a', '/b']
}

const pathToken = fc.oneof(
  {
    weight: 30,
    arbitrary: fc.constantFrom(
      '/a',
      '/b',
      '/users',
      '/:id',
      '/:name',
      '/*rest',
      '{/:opt}',
      '/a{/:x}',
      '/:a-:b',
      '/:id.json',
      '/'
    )
  },
  { weight: 8, arbitrary: fc.constantFrom('/A', '{/b}', '/x-y', '', '/\\:lit', '/%61', '/sn%C3%B6w', '/a/', '/1') },
  { weight: 1, arbitrary: fc.constantFrom('/:', '/(', '/*', '/?', '/a)') }
)

const stringPath = fc
  .array(pathToken, { maxLength: 3 })
  .map((tokens) => ({ kind: 'string', tokens, value: tokens.join('') }))

const regexpPath = fc
  .record({ source: fc.constantFrom(...Object.keys(REGEXPS)), flags: fc.constantFrom('', '', 'i', 'g') })
  .map((r) => ({ kind: 'regexp', ...r }))

const pathSpec = fc.oneof(
  { weight: 12, arbitrary: stringPath },
  { weight: 3, arbitrary: regexpPath },
  {
    weight: 3,
    arbitrary: fc
      .array(
        fc.oneof(
          { weight: 4, arbitrary: stringPath },
          { weight: 1, arbitrary: regexpPath },
          { weight: 1, arbitrary: fc.array(stringPath, { maxLength: 2 }).map((items) => ({ kind: 'array', items })) }
        ),
        { maxLength: 3 }
      )
      .map((items) => ({ kind: 'array', items }))
  },
  { weight: 1, arbitrary: fc.constantFrom(undefined, null, 42, true, {}).map((value) => ({ kind: 'junk', value })) }
)

const optionValue = fc.constantFrom(undefined, true, false, true, false, 0, 1, '', 'yes', null)
const options = fc.oneof(
  { weight: 1, arbitrary: fc.constantFrom(undefined, null, 'options', 0) },
  {
    weight: 6,
    arbitrary: fc.record(
      { caseSensitive: optionValue, mergeParams: optionValue, strict: optionValue },
      { requiredKeys: [] }
    )
  }
)

const method = fc.constantFrom(
  'get',
  'get',
  'get',
  'post',
  'put',
  'delete',
  'head',
  'options',
  'patch',
  'all',
  'all',
  'm-search'
)
const junkHandler = fc.constantFrom('not a function', 42, null, undefined, {}).map((value) => ({ kind: 'junk', value }))

function programArb(depth) {
  const single =
    depth > 0 ? fc.oneof({ weight: 6, arbitrary: handler }, { weight: 2, arbitrary: routerArb(depth - 1) }) : handler
  const handlerArg = fc.oneof(
    { weight: 30, arbitrary: single },
    { weight: 4, arbitrary: fc.array(fc.oneof(single, fc.array(single, { maxLength: 2 })), { maxLength: 3 }) },
    { weight: 1, arbitrary: junkHandler }
  )
  const handlers = fc.oneof(
    { weight: 30, arbitrary: fc.array(handlerArg, { minLength: 1, maxLength: 3 }) },
    { weight: 1, arbitrary: fc.constant([]) }
  )
  const op = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant('use'),
        path: fc.oneof({ weight: 1, arbitrary: fc.constant(NO_PATH) }, { weight: 2, arbitrary: pathSpec }),
        handlers
      })
    },
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('verb'), method, path: pathSpec, handlers }) },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('route'),
        path: pathSpec,
        chain: fc.array(fc.record({ method, handlers }), { maxLength: 3 })
      })
    },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant('param'),
        name: fc.oneof(
          { weight: 30, arbitrary: fc.constantFrom('id', 'id', 'name', 'rest', 'opt', 'x', 'a', 'b', '0') },
          { weight: 1, arbitrary: fc.constantFrom(undefined, '', 1) }
        ),
        fn: paramCallback
      })
    },
    // more handlers than the synchronous limit (100) of a router and a route
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant('many'),
        on: fc.constantFrom('use', 'route'),
        path: stringPath,
        count: fc.constantFrom(101, 102, 150)
      })
    }
  )
  return fc.record({
    construct: fc.constantFrom('new', 'call'),
    options,
    ops: fc.array(op, { minLength: 1, maxLength: depth > 0 ? 7 : 4 })
  })
}

function routerArb(depth) {
  return programArb(depth).map((program) => ({ kind: 'router', program }))
}

// Request paths that match the program's paths (or come close): each
// path's tokens replaced by what matches them, with the paths of mounted
// routers after their mount paths
function pathsFor(spec) {
  if (spec === NO_PATH) return ['']
  switch (spec.kind) {
    case 'string': {
      let out = ['']
      for (const token of spec.tokens) {
        const next = []
        for (const prefix of out) for (const piece of TOKENS[token]) next.push(prefix + piece)
        out = next.slice(0, 6)
      }
      return out
    }
    case 'regexp':
      return REGEXPS[spec.source]
    case 'array':
      return spec.items.flatMap(pathsFor)
    default:
      return []
  }
}

function candidates(program, out = new Set()) {
  for (const op of program.ops) {
    const own = op.kind === 'param' ? [] : op.kind === 'many' ? pathsFor(op.path) : pathsFor(op.path)
    for (const p of own) out.add(p || '/')
    const args = op.kind === 'route' ? op.chain.flatMap((link) => link.handlers) : op.handlers || []
    for (const arg of args.flat(Infinity)) {
      if (arg.kind !== 'router') continue
      const inner = [...candidates(arg.program)]
      // a router mounted with use() sees the path after the mount path;
      // one in a route sees the whole path
      const prefixes = op.kind === 'use' ? own : ['']
      for (const prefix of prefixes) for (const p of inner) out.add(prefix + (p === '/' ? '' : p) || '/')
    }
  }
  return out
}

const segment = fc.oneof(
  { weight: 12, arbitrary: fc.constantFrom('a', 'a', 'a', 'b', 'b', 'users', '1', '1', '42', 'A') },
  {
    weight: 4,
    arbitrary: fc.constantFrom(
      'x-y',
      'a-b',
      '1.json',
      'x%20y',
      '%E2%98%83',
      '%',
      '%zz',
      '%2F',
      'sn%C3%B6w',
      ':lit',
      'B',
      'USERS',
      ''
    )
  }
)

const randomPath = fc
  .record({
    segments: fc.array(segment, { maxLength: 4 }),
    trailing: fc.boolean(),
    double: fc.constantFrom(false, false, false, true)
  })
  .map((u) => {
    let p = '/' + u.segments.join('/')
    if (u.trailing && p !== '/') p += '/'
    if (u.double) p = '/' + p
    return p
  })

// A request URL: a path from the program or a random one, changed in the
// ways routers tell apart (case, a trailing slash, a query, absolute)
function urlFor(program) {
  const known = [...candidates(program)].slice(0, 40)
  const base = known.length
    ? fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...known) }, { weight: 1, arbitrary: randomPath })
    : randomPath
  return fc
    .record({
      base,
      change: fc.constantFrom('none', 'none', 'none', 'none', 'trailing', 'upper', 'lower', 'double'),
      query: fc.constantFrom('', '', '', '', '?q=1', '?url=http://example.com/a/b', '?'),
      absolute: fc.constantFrom(false, false, false, false, false, true)
    })
    .map((u) => {
      let p = u.base
      if (u.change === 'trailing') p = p.endsWith('/') ? (p.length > 1 ? p.slice(0, -1) : p) : p + '/'
      if (u.change === 'upper') p = p.toUpperCase()
      if (u.change === 'lower') p = p.toLowerCase()
      if (u.change === 'double') p = '/' + p
      return (u.absolute ? 'http://example.com' : '') + p + u.query
    })
}

function directRequest(program) {
  return fc.record({
    method: fc.constantFrom(
      'GET',
      'GET',
      'GET',
      'GET',
      'HEAD',
      'POST',
      'OPTIONS',
      'OPTIONS',
      'PUT',
      'DELETE',
      'get',
      'M-SEARCH',
      'BREW',
      undefined
    ),
    url: fc.oneof(
      { weight: 20, arbitrary: urlFor(program) },
      { weight: 1, arbitrary: fc.constantFrom('', '*', undefined, 'a/b', '//') }
    ),
    preset: fc.oneof(
      { weight: 5, arbitrary: fc.constant({}) },
      {
        weight: 2,
        arbitrary: fc.record(
          {
            params: fc.constantFrom({}, { parent: 'p' }, { 0: 'zero', 1: 'one', id: 'parent' }, 'junk'),
            baseUrl: fc.constantFrom('', '/base'),
            originalUrl: fc.constantFrom('/original')
          },
          { requiredKeys: [] }
        )
      }
    )
  })
}

function httpRequest(program) {
  return fc.record({
    method: fc.constantFrom('GET', 'GET', 'GET', 'HEAD', 'POST', 'OPTIONS', 'OPTIONS', 'PUT', 'DELETE', 'PATCH'),
    url: urlFor(program)
  })
}

const program = programArb(2)

const directCase = program.chain((p) =>
  fc.record({
    program: fc.constant(p),
    requests: fc.array(directRequest(p), { minLength: 1, maxLength: 5 }),
    traced: fc.boolean()
  })
)

const httpCase = program.chain((p) =>
  fc.record({
    program: fc.constant(p),
    requests: fc.array(httpRequest(p), { minLength: 1, maxLength: 3 }),
    traced: fc.boolean()
  })
)

// --- the properties ----------------------------------------------------------

describe('property: the same as router 2.3.0', function () {
  it('random routers and requests, through router(req, res, done)', async function () {
    await fc.assert(
      fc.asyncProperty(directCase, (kase) => same(kase, direct)),
      { numRuns: RUNS, seed: SEED }
    )
  })

  it('random routers and requests, on real HTTP servers with finalhandler', async function () {
    await fc.assert(
      fc.asyncProperty(httpCase, (kase) => same(kase, overHttp)),
      { numRuns: Math.ceil(RUNS / 4), seed: SEED }
    )
  })

  it('Promise-like handlers and parameter callbacks: the same deprecations', async function () {
    const thenable = { kind: 'handler', arity: 3, named: true, action: 'thenable' }
    const kase = {
      program: {
        construct: 'new',
        options: undefined,
        ops: [
          { kind: 'param', name: 'id', fn: { kind: 'param', action: 'thenable' } },
          { kind: 'use', path: NO_PATH, handlers: [thenable] },
          { kind: 'verb', method: 'get', path: { kind: 'string', value: '/:id' }, handlers: [thenable, thenable] }
        ]
      },
      requests: [{ method: 'GET', url: '/1', preset: {} }],
      traced: false
    }
    const ours = await observe(fork, kase, direct)
    const theirs = await observe(reference, kase, direct)
    assertSame(ours, theirs)
    assert.notDeepStrictEqual(ours.deprecations, [])
  })

  it('handle() without a callback throws the same error', function () {
    const describeThrow = (lib) => {
      try {
        lib.Router().handle({ method: 'GET', url: '/' }, {})
      } catch (err) {
        return show(err)
      }
    }
    assert.deepStrictEqual(describeThrow(fork), describeThrow(reference))
  })
})

describe('property: the exports, as router 2.3.0', function () {
  // Every own property: its descriptor, with functions by name and length
  function shape(value, seen = new Set()) {
    if (typeof value !== 'function' && (typeof value !== 'object' || value === null)) return show(value)
    if (seen.has(value)) return { seen: true }
    seen.add(value)
    const out = { type: typeof value, name: value.name, length: value.length, props: [] }
    for (const key of Reflect.ownKeys(value)) {
      const d = Object.getOwnPropertyDescriptor(value, key)
      const entry = {
        key: typeof key === 'symbol' ? { symbol: key.description } : key,
        enumerable: d.enumerable,
        configurable: d.configurable,
        writable: d.writable,
        get: typeof d.get,
        set: typeof d.set
      }
      if ('value' in d) {
        entry.value =
          key === 'prototype' || (typeof d.value === 'function' && key === 'Route')
            ? shape(d.value, seen)
            : show(d.value)
      }
      out.props.push(entry)
    }
    out.proto = show(Object.getPrototypeOf(value))
    return out
  }

  for (const name of ['Router', 'Layer', 'Route', 'symbols', 'tracing', 'param']) {
    it(name + ': the same names, lengths and descriptors', function () {
      assert.deepStrictEqual(shape(fork[name]), shape(reference[name]))
    })
  }

  it('a router and a route: the same own properties and prototypes', function () {
    const describeInstances = (lib) => {
      const router = lib.Router()
      const route = router.route('/')
      return {
        router: shape(router),
        routerProto: Object.getPrototypeOf(router) === lib.Router.prototype,
        route: shape(route),
        layer: shape(router.stack[0]),
        callable: typeof router
      }
    }
    assert.deepStrictEqual(describeInstances(fork), describeInstances(reference))
  })
})

describe('property: what `import` sees, as router 2.3.0', function () {
  // Node's own import, in a child process: the names it lists come from
  // cjs-module-lexer reading the compiled files, so an `__esModule` marker or
  // an export it can't see changes them
  const files = ['index.js', 'lib/layer.js', 'lib/param.js', 'lib/route.js', 'lib/symbols.js', 'lib/tracing.js']
  it('the same names for every file, and default is module.exports', function () {
    const script = [
      "import { createRequire } from 'node:module'",
      "import { pathToFileURL } from 'node:url'",
      'const require = createRequire(import.meta.url)',
      'const out = []',
      'for (const file of process.argv.slice(1)) {',
      '  const ns = await import(pathToFileURL(file).href)',
      '  out.push({ names: Object.keys(ns), same: ns.default === require(file) })',
      '}',
      'console.log(JSON.stringify(out))'
    ].join('\n')
    const run = (root) =>
      JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', script, ...files.map((f) => path.join(root, f))], {
          encoding: 'utf8'
        })
      )
    const ours = run(path.dirname(require.resolve('..')))
    const theirs = run(path.dirname(require.resolve('router-2.3.0')))
    assert.deepStrictEqual(ours, theirs)
    for (const entry of ours) assert.strictEqual(entry.same, true)
  })
})
