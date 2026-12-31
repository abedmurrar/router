/*!
 * router
 * Copyright(c) 2013 Roman Shtylman
 * Copyright(c) 2014-2022 Douglas Christopher Wilson
 * MIT Licensed
 */

'use strict'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { MatchFunction } from 'path-to-regexp'
import type RouteModule = require('./lib/route')
import type { RouterRequest } from './lib/symbols'

/**
 * Module dependencies.
 *
 * Loaded with `require` and typed with `typeof import(...)`, so the compiled
 * output calls them directly, with no interop helpers in between.
 * @private
 */

const callParam = require('./lib/param') as typeof import('./lib/param')
const Layer = require('./lib/layer') as typeof import('./lib/layer')
const { matchedRoute } = require('./lib/symbols') as typeof import('./lib/symbols')
const { recordError, requestChannel, shouldTrace, traceParam } =
  require('./lib/tracing') as typeof import('./lib/tracing')
const { METHODS } = require('node:http') as typeof import('node:http')
const parseUrl = require('parseurl') as typeof import('parseurl')
const Route = require('./lib/route') as typeof import('./lib/route')
const debug = (require('debug') as typeof import('debug'))('router')
// 2.3.0 uses the global Buffer; this is the same object, from node:buffer
const { Buffer } = require('node:buffer') as typeof import('node:buffer')

/**
 * Module variables.
 * @private
 */

const slice = Array.prototype.slice
const flatten = Array.prototype.flat
const methods = METHODS.map((method) => method.toLowerCase()) as Array<Router.Method | 'all'>

/**
 * Expose `Router`.
 *
 * `export =` compiles to `module.exports = Router` alone, which tsc puts at
 * the end of index.js; 2.3.0 assigns it here. A file with an ES `export`
 * (even of types only) would also get tsc's `__esModule` marker, which
 * `import` then lists as a name; 2.3.0 has none.
 */

/**
 * Initialize a new `Router` with the given `options`.
 *
 * `Router` is a function expression typed as index.d.ts's constructor,
 * with the prototype it gives routers; nothing calls it before this line.
 *
 * @param {object} [options]
 * @return {Router} which is a callable function
 * @public
 */

const Router = function Router(this: Router.Router, options?: Router.RouterOptions): Router.Router {
  if (!(this instanceof Router)) {
    return new (Router as Router.RouterConstructor)(options)
  }

  const opts: Router.RouterOptions = options || {}

  // a function expression, typed as the router it becomes; named `router`
  // by the assignment, as 2.3.0's function declaration is
  const router = function (req: IncomingMessage, res: ServerResponse, next: Router.NextFunction): void {
    router.handle(req, res, next)
  } as Router.Router

  // inherit from the correct prototype
  Object.setPrototypeOf(router, this)

  router.caseSensitive = opts.caseSensitive
  router.mergeParams = opts.mergeParams
  router.params = {}
  router.strict = opts.strict
  router.stack = []

  return router
} as unknown as Router.RouterConstructor & { prototype: Router.Router }
export = Router

/**
 * Expose `Route`.
 *
 * Set on the function itself, since `export =` assigns `module.exports` at
 * the end of index.js. Node's `import`, which takes the names it lists from
 * the text of index.js (cjs-module-lexer), finds it in the
 * `module.exports.Route =` line, as in 2.3.0; at run time that line writes
 * to the original exports object, which the final assignment replaces.
 * test/property.js checks the names `import` lists.
 */

Router.Route = Route
module.exports.Route = Route

/**
 * Router prototype inherits from a Function.
 */

/* istanbul ignore next */
/* node:coverage ignore next */
Router.prototype = function () {} as unknown as Router.Router

/**
 * Map the given param placeholder `name`(s) to the given callback.
 *
 * Parameter mapping is used to provide pre-conditions to routes
 * which use normalized placeholders. For example a _:user_id_ parameter
 * could automatically load a user's information from the database without
 * any additional code.
 *
 * The callback uses the same signature as middleware, the only difference
 * being that the value of the placeholder is passed, in this case the _id_
 * of the user. Once the `next()` function is invoked, just like middleware
 * it will continue on to execute the route, or subsequent parameter functions.
 *
 * Just like in middleware, you must either respond to the request or call next
 * to avoid stalling the request.
 *
 *  router.param('user_id', function(req, res, next, id){
 *    User.find(id, function(err, user){
 *      if (err) {
 *        return next(err)
 *      } else if (!user) {
 *        return next(new Error('failed to load user'))
 *      }
 *      req.user = user
 *      next()
 *    })
 *  })
 *
 * @param {string} name
 * @param {function} fn
 * @public
 */

Router.prototype.param = function param(this: Router.Router, name: string, fn: Router.RequestParamHandler) {
  if (!name) {
    throw new TypeError('argument name is required')
  }

  if (typeof name !== 'string') {
    throw new TypeError('argument name must be a string')
  }

  if (!fn) {
    throw new TypeError('argument fn is required')
  }

  if (typeof fn !== 'function') {
    throw new TypeError('argument fn must be a function')
  }

  let params = this.params[name]

  if (!params) {
    params = this.params[name] = []
  }

  params.push(fn)

  return this
}

/**
 * Dispatch a req, res into the router.
 *
 * @private
 */

Router.prototype.handle = function handle(
  this: Router.Router,
  req: RouterRequest,
  res: Router.Response,
  callback: Router.NextFunction
): void {
  if (!callback) {
    throw new TypeError('argument callback is required')
  }

  debug('dispatching %s %s', req.method, req.url)

  let idx = 0
  let methods: string[] | undefined
  const protohost = getProtohost(req.url) || ''
  let removed = ''
  const self = this
  let slashAdded = false
  let sync = 0
  const paramcalled: Record<string, ParamCalled> = {}

  // middleware and routes
  const stack = this.stack

  // manage inter-router variables
  const parentParams = req.params
  const parentUrl = req.baseUrl || ''
  let done = restore(callback, req, 'baseUrl', 'next', 'params', matchedRoute)

  // setup next layer
  req.next = next

  // for options requests, respond with a default if nothing else responds
  if (req.method === 'OPTIONS') {
    methods = []
    done = wrap(done, generateOptionsResponder(res, methods))
  }

  // setup basic req values
  req.baseUrl = parentUrl
  req.originalUrl = req.originalUrl || req.url

  next()

  function next(err?: unknown): void | NodeJS.Immediate {
    // The error has already left its originating callback. Remember it even
    // when that callback was not traced, so enclosing routers cannot claim it.
    if (err) recordError(req, err)

    let layerError = err === 'route' ? null : err

    // remove added slash, unless the layer rewrote the path under a mount
    // path that has no trailing slash
    if (slashAdded) {
      const pathIsRoot = req.url === '/' || req.url.startsWith('/?')
      if (pathIsRoot || (removed.endsWith('/') && req.url[0] === '/')) {
        req.url = req.url.slice(1)
      }
      slashAdded = false
    }

    // restore altered req.url
    if (removed.length !== 0) {
      req.baseUrl = parentUrl
      req.url = protohost + removed + req.url.slice(protohost.length)
      removed = ''
    }

    // signal to exit router
    if (layerError === 'router') {
      setImmediate(done, null)
      return
    }

    // no more matching layers
    if (idx >= stack.length) {
      setImmediate(done, layerError)
      return
    }

    // max sync stack
    if (++sync > 100) {
      return setImmediate(next, err)
    }

    // get pathname of request
    const path = getPathname(req)

    if (path == null) {
      return done(layerError)
    }

    // find next matching layer
    let layer!: Router.Layer
    let match: Router.LayerMatch | false | undefined
    let route: RouteModule.Route | undefined

    while (!match && idx < stack.length) {
      layer = stack[idx++] as Router.Layer
      route = layer.route

      try {
        match = layer.match(path)
      } catch (err) {
        // Matching can fail before a handler runs (for example, URI decoding).
        // Forwarding that error must not attribute it to a later handler.
        recordError(req, err)
        // hold on to layerError
        layerError = layerError || err
        match = false
      }

      if (!match) {
        continue
      }

      if (!route) {
        // process non-route handlers normally
        continue
      }

      if (layerError) {
        // routes do not match with a pending error
        match = false
        continue
      }

      const method = req.method as string
      const hasMethod = route._handlesMethod(method)

      // build up automatic options response
      if (!hasMethod && method === 'OPTIONS' && methods) {
        methods.push.apply(methods, route._methods())
      }

      // don't even bother matching route
      if (!hasMethod && method !== 'HEAD') {
        match = false
      }
    }

    // no match
    if (!match) {
      return done(layerError)
    }

    // store route for dispatch on change
    if (route) {
      req.route = route
    }

    // Keep matched values local to this request before param callbacks can yield.
    req[matchedRoute] = match.pattern
    req.params = self.mergeParams ? mergeParams(match.params, parentParams) : match.params

    // this should be done for the layer
    processParams(self.params, layer, match.keys, paramcalled, req, res, function (err?: unknown) {
      if (err) {
        next(layerError || err)
      } else if (route) {
        layer.handleRequest(req, res, next)
      } else {
        trimPrefix(layer, layerError, (match as Router.LayerMatch).path, path)
      }

      sync = 0
    })
  }

  function trimPrefix(layer: Router.Layer, layerError: unknown, layerPath: string, path: string): void {
    if (layerPath.length !== 0) {
      // Validate path is a prefix match
      if (layerPath !== path.substring(0, layerPath.length)) {
        next(layerError)
        return
      }

      // Validate path breaks on a path separator
      const c = path[layerPath.length]
      if (c && c !== '/') {
        next(layerError)
        return
      }

      // Trim off the part of the url that matches the route
      // middleware (.use stuff) needs to have the path stripped
      debug('trim prefix (%s) from url %s', layerPath, req.url)
      removed = layerPath
      req.url = protohost + req.url.slice(protohost.length + removed.length)

      // Ensure leading slash
      if (!protohost && req.url[0] !== '/') {
        req.url = '/' + req.url
        slashAdded = true
      }

      // Setup base URL (no trailing slash)
      req.baseUrl =
        parentUrl + (removed[removed.length - 1] === '/' ? removed.substring(0, removed.length - 1) : removed)
    }

    debug('%s %s : %s', layer.name, layerPath, req.originalUrl)

    if (layerError) {
      layer.handleError(layerError, req, res, next)
    } else {
      layer.handleRequest(req, res, next)
    }
  }
}

/**
 * Use the given middleware function, with optional path, defaulting to "/".
 *
 * Use (like `.all`) will run for any http METHOD, but it will not add
 * handlers for those methods so OPTIONS requests will not consider `.use`
 * functions even if they could respond.
 *
 * The other difference is that _route_ path is stripped and not visible
 * to the handler function. The main effect of this feature is that mounted
 * handlers can operate without any code changes regardless of the "prefix"
 * pathname.
 *
 * @public
 */

Router.prototype.use = function use(this: Router.Router, handler: unknown): Router.Router {
  let offset = 0
  let path: unknown = '/'

  // default path to '/'
  // disambiguate router.use([handler])
  if (typeof handler !== 'function') {
    let arg = handler

    while (Array.isArray(arg) && arg.length !== 0) {
      arg = arg[0]
    }

    // first arg is the path
    if (typeof arg !== 'function') {
      offset = 1
      path = handler
    }
  }

  const callbacks: unknown[] = flatten.call(slice.call(arguments, offset), Infinity)

  if (callbacks.length === 0) {
    throw new TypeError('argument handler is required')
  }

  for (let i = 0; i < callbacks.length; i++) {
    const fn = callbacks[i]

    if (typeof fn !== 'function') {
      throw new TypeError('argument handler must be a function')
    }

    // add the middleware
    debug('use %o %s', path, fn.name || '<anonymous>')

    const layer = new Layer(
      path as Router.Path,
      {
        sensitive: this.caseSensitive,
        strict: false,
        end: false
      },
      fn as Router.Handler<any>
    )

    layer.route = undefined

    this.stack.push(layer)
  }

  return this
}

/**
 * Create a new Route for the given path.
 *
 * Each route contains a separate middleware stack and VERB handlers.
 *
 * See the Route api documentation for details on adding handlers
 * and middleware to routes.
 *
 * @param {string} path
 * @return {Route}
 * @public
 */

Router.prototype.route = function route<R extends Router.Path>(this: Router.Router, path: R): RouteModule.Route<R> {
  const route = new Route(path)

  const layer = new Layer(
    path,
    {
      sensitive: this.caseSensitive,
      strict: this.strict,
      end: true
    },
    handle
  )

  function handle(req: Router.Request<any>, res: Router.Response, next: Router.NextFunction): void {
    route.dispatch(req, res, next)
  }

  layer.route = route

  this.stack.push(layer)
  return route
}

/**
 * List the routes and mounted routers registered on this router.
 *
 * Returns one `{ path, methods, router }` object per registered path.
 * `methods` lists registered HTTP methods in first registration order,
 * with `'*'` representing `.all()` handlers. The automatic `HEAD` for
 * `GET` routes is appended unless explicitly registered. It is `undefined`
 * for mounted routers. Plain middleware is not listed.
 * `router` is the mounted router instance for
 * `.use(path, router)` layers, so consumers can recurse by calling
 * `router.listRoutes()` themselves when it is available.
 *
 * @return {Array<{path: string|RegExp, methods: Array<string>|undefined, router: Router|undefined}>}
 * @public
 */
Router.prototype.listRoutes = function listRoutes(this: Router.Router): Router.RouteInfo[] {
  const routes: Router.RouteInfo[] = []

  for (const layer of this.stack) {
    const route = layer.route
    const router =
      !route && Array.isArray((layer.handle as Partial<Router.MountedRouter>).stack)
        ? (layer.handle as Router.MountedRouter)
        : undefined

    if (!route && !router) {
      continue
    }

    const methods = route ? route._methods(true) : undefined

    if (Array.isArray(layer.rawPath)) {
      for (const path of layer.rawPath) {
        routes.push({ path, methods: methods && methods.slice(), router } as Router.RouteInfo)
      }
    } else {
      routes.push({ path: layer.rawPath, methods, router } as Router.RouteInfo)
    }
  }

  return routes
}

// create Router#VERB functions
methods.concat('all').forEach(function (method) {
  Router.prototype[method] = function (this: Router.Router, path: Router.Path): Router.Router {
    const route = this.route(path)
    ;(route[method] as Function).apply(route, slice.call(arguments, 1))
    return this
  }
})

/**
 * Generate a callback that will make an OPTIONS response.
 *
 * @param {OutgoingMessage} res
 * @param {array} methods
 * @private
 */

function generateOptionsResponder(
  res: Router.Response,
  methods: string[]
): (fn: Router.NextFunction, err?: unknown) => void {
  return function onDone(fn: Router.NextFunction, err?: unknown): void {
    if (err || methods.length === 0) {
      return fn(err)
    }

    trySendOptionsResponse(res, methods, fn)
  }
}

/**
 * Get pathname of request.
 *
 * @param {IncomingMessage} req
 * @private
 */

function getPathname(req: RouterRequest): string | null | undefined {
  try {
    return (parseUrl(req) as NonNullable<ReturnType<typeof parseUrl>>).pathname
  } catch (_err) {
    return undefined
  }
}

/**
 * Get get protocol + host for a URL.
 *
 * @param {string} url
 * @private
 */

function getProtohost(url: string): string | undefined {
  if (typeof url !== 'string' || url.length === 0 || url[0] === '/') {
    return undefined
  }

  const searchIndex = url.indexOf('?')
  const pathLength = searchIndex !== -1 ? searchIndex : url.length
  const fqdnIndex = url.substring(0, pathLength).indexOf('://')

  return fqdnIndex !== -1 ? url.substring(0, url.indexOf('/', 3 + fqdnIndex)) : undefined
}

/**
 * Merge params with parent params
 *
 * @private
 */

function mergeParams(params: Router.Params, parent: unknown): Router.Params {
  if (typeof parent !== 'object' || !parent) {
    return params
  }

  // make copy of parent for base
  const obj = Object.assign({}, parent)

  // simple non-numeric merging
  if (!(0 in params) || !(0 in parent)) {
    return Object.assign(obj, params)
  }

  let i = 0
  let o = 0

  // determine numeric gap in params
  while (i in params) {
    i++
  }

  // determine numeric gap in parent
  while (o in parent) {
    o++
  }

  // offset numeric indices in params before merge
  for (i--; i >= 0; i--) {
    params[i + o] = params[i]

    // create holes for the merge when necessary
    if (i < o) {
      delete params[i]
    }
  }

  return Object.assign(obj, params)
}

/**
 * Process any parameters for the layer.
 *
 * @private
 */

function processParams(
  params: Record<string, Router.RequestParamHandler[] | undefined>,
  layer: Router.Layer,
  keys: string[],
  called: Record<string, ParamCalled>,
  req: RouterRequest,
  res: Router.Response,
  done: (err?: unknown) => void
): void {
  // fast track
  if (!keys || keys.length === 0) {
    return done()
  }

  let i = 0
  let paramIndex = 0
  let key: string
  let paramVal: unknown
  let paramCallbacks: Router.RequestParamHandler[]
  let paramCalled!: ParamCalled

  // process params in order
  // param callbacks can be async
  function param(err?: unknown): void {
    if (err) {
      return done(err)
    }

    if (i >= keys.length) {
      return done()
    }

    // Not in router 2.3.0, where a parameter without a callback, or without a
    // value, took the place of the one before in the state below. Then a
    // callback that called next() again, or rejected after it, threw a
    // TypeError that nothing could catch, and ended the process. So did one
    // that did it after the request had left the router: no req.params by then
    const name = keys[i++] as string
    const value = req.params?.[name]
    const callbacks = params[name]

    if (value === undefined || !callbacks) {
      return param()
    }

    paramIndex = 0
    key = name
    paramVal = value
    paramCallbacks = callbacks
    paramCalled = called[key] as ParamCalled

    // param previously called with same value or error occurred
    if (paramCalled && (paramCalled.match === paramVal || (paramCalled.error && paramCalled.error !== 'route'))) {
      // restore value
      req.params[key] = paramCalled.value

      // next param
      return param(paramCalled.error)
    }

    called[key] = paramCalled = {
      error: null,
      match: paramVal,
      value: paramVal
    }

    paramCallback()
  }

  // single param callbacks
  function paramCallback(err?: unknown): void {
    const fn = paramCallbacks[paramIndex++]

    // store updated value
    paramCalled.value = req.params?.[key]

    if (err) {
      // store error
      paramCalled.error = err
      param(err)
      return
    }

    if (!fn) return param()

    if (shouldTrace(requestChannel)) {
      traceParam(
        fn,
        {
          req,
          res,
          layer,
          handler: fn,
          route: req[matchedRoute],
          param: key
        },
        paramCallback,
        paramVal,
        key
      )
      return
    }

    callParam(fn, req, res, paramCallback, paramVal, key)
  }

  param()
}

/**
 * Restore obj props after function
 *
 * @private
 */

function restore<T extends object>(
  fn: (...args: any[]) => void,
  obj: T,
  ...props: Array<keyof T>
): (...args: any[]) => void
function restore(fn: (...args: any[]) => void, obj: Record<PropertyKey, unknown>): (...args: any[]) => void {
  const props = new Array<PropertyKey>(arguments.length - 2)
  const vals = new Array<unknown>(arguments.length - 2)

  for (let i = 0; i < props.length; i++) {
    props[i] = arguments[i + 2]
    vals[i] = obj[props[i] as PropertyKey]
  }

  return function (this: unknown): void {
    // restore vals
    for (let i = 0; i < props.length; i++) {
      obj[props[i] as PropertyKey] = vals[i]
    }

    return fn.apply(this, arguments as unknown as unknown[])
  }
}

/**
 * Send an OPTIONS response.
 *
 * @private
 */

function sendOptionsResponse(res: Router.Response, methods: string[]): void {
  const options: Record<string, boolean> = Object.create(null)

  // build unique method map
  for (let i = 0; i < methods.length; i++) {
    options[methods[i] as string] = true
  }

  // construct the allow list
  const allow = Object.keys(options).sort().join(', ')

  // send response
  res.setHeader('Allow', allow)
  // not in router 2.3.0: a client refuses it next to a Transfer-Encoding. A
  // response made by hand, as in a test, may have no getHeader
  if (!res.getHeader?.('Transfer-Encoding')) res.setHeader('Content-Length', Buffer.byteLength(allow))
  res.setHeader('Content-Type', 'text/plain')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(allow)
}

/**
 * Try to send an OPTIONS response.
 *
 * @private
 */

function trySendOptionsResponse(res: Router.Response, methods: string[], next: Router.NextFunction): void {
  try {
    sendOptionsResponse(res, methods)
  } catch (err) {
    next(err)
  }
}

/**
 * Wrap a function
 *
 * @private
 */

function wrap(old: (...args: any[]) => void, fn: (...args: any[]) => void): (...args: any[]) => void {
  return function proxy(this: unknown): void {
    const args = new Array<unknown>(arguments.length + 1)

    args[0] = old
    for (let i = 0, len = arguments.length; i < len; i++) {
      args[i + 1] = arguments[i]
    }

    fn.apply(this, args)
  }
}

/**
 * What processParams remembers about a parameter within one request: the
 * value it matched, the value after its callbacks, and the error they gave.
 * @private
 */

interface ParamCalled {
  error: unknown
  match: unknown
  value: unknown
}

/**
 * The types this module exports, merged with the constructor (types only,
 * so nothing is emitted for them): index.d.ts's, the same text, which
 * test/types.ts checks against it both ways.
 * @public
 */

declare namespace Router {
  /**
   * Continues dispatch, forwards an error, or skips the current route or router.
   * Use `next('route')` to skip a route and `next('router')` to exit the router.
   */
  type NextFunction = RouteModule.NextFunction
  type Params = Record<string, string | string[] | undefined>

  /** Can be augmented to describe properties added by middleware. */
  interface Request<P = Params> extends IncomingMessage {
    params: P
    baseUrl: string
    originalUrl: string
    route?: Route
    next?: NextFunction
  }

  /** Can be augmented to describe properties and methods added by middleware. */
  interface Response extends ServerResponse {}

  type RequestHandler<P = Params> = RouteModule.RequestHandler<P>
  type ErrorRequestHandler<P = Params> = RouteModule.ErrorRequestHandler<P>
  /**
   * Processes a matched path parameter before the layer's handlers run.
   * Call `next()` to continue, or respond to the request.
   * Rejected promises are forwarded as errors; resolved promises do not call `next()`.
   *
   * @param value The matched parameter value.
   * @param name The parameter name supplied to `router.param()`.
   */
  type RequestParamHandler = (req: Request, res: Response, next: NextFunction, value: any, name: string) => void
  type Handler<P = Params> = RouteModule.Handler<P>
  type HandlerArg<F extends Handler<any> = Handler> = RouteModule.HandlerArg<F>
  type Method = RouteModule.Method
  type Path = RouteModule.Path
  type Route<R extends Path = Path> = RouteModule.Route<R>
  type RouteParameters<R extends Path> = RouteModule.RouteParameters<R>

  /** A mounted router may come from a version without route introspection. */
  interface MountedRouter {
    (req: IncomingMessage, res: ServerResponse, next: NextFunction): unknown
    stack: unknown[]
    listRoutes?(): RouteInfo[]
  }

  /** One registered path, with either route methods or a mounted router. */
  type RouteInfo = {
    path: string | RegExp
  } & (
    | {
        /** Uppercase methods and `'*'` for `.all()`, or an empty array for a route without handlers. */
        methods: string[]
        router: undefined
      }
    | {
        methods: undefined
        router: MountedRouter
      }
  )

  /** The result of one internal layer match, separate from other requests. */
  interface LayerMatch {
    params: Params
    path: string
    keys: string[]
    pattern: string | RegExp
  }

  /** Internal layer metadata. Its shape may change between releases. */
  interface Layer {
    handle: Handler<any>
    name: string
    /** The registered path, with path arrays flattened and copied at registration. */
    rawPath: string | RegExp | Array<string | RegExp>
    slash: boolean
    route?: Route | undefined
    method?: Method | undefined
    matchers: Array<MatchFunction<Params>>
    match(path: string | null | undefined): LayerMatch | false
    handleRequest(req: Request<any>, res: Response, next: NextFunction): void
    handleError(error: any, req: Request<any>, res: Response, next: NextFunction): void
  }

  type RouterMethod<T> = {
    <R extends string | RegExp, P = RouteParameters<R>>(
      path: R,
      handler: HandlerArg<RequestHandler<P>>,
      ...handlers: Array<HandlerArg<RequestHandler<P>>>
    ): T
    <R extends string | RegExp, P = RouteParameters<R>>(
      path: R,
      handler: HandlerArg<Handler<P>>,
      ...handlers: Array<HandlerArg<Handler<P>>>
    ): T
    <F extends Handler<any> = RequestHandler>(path: Path, handler: HandlerArg<F>, ...handlers: Array<HandlerArg<F>>): T
    <P = Params>(
      path: Path,
      handler: HandlerArg<RequestHandler<P>>,
      ...handlers: Array<HandlerArg<RequestHandler<P>>>
    ): T
    <P = Params>(path: Path, handler: HandlerArg<Handler<P>>, ...handlers: Array<HandlerArg<Handler<P>>>): T
  }

  interface RouterOptions {
    caseSensitive?: boolean
    /**
     * Preserve parent `req.params` when matching this router's layers.
     * This router's named parameters take precedence over parent parameters.
     * Parent parameter names are not inferred from the child route's path;
     * include them in an explicit parameter type when needed.
     * @default false
     */
    mergeParams?: boolean
    strict?: boolean
  }

  type MethodHandlers<T> = { [M in Method | 'all']: RouterMethod<T> }

  interface Router {
    (req: IncomingMessage, res: ServerResponse, callback: NextFunction): void

    params: Record<string, any>
    stack: Layer[]
    caseSensitive: boolean | undefined
    /** Whether to preserve parent `req.params`. Disabled when false or undefined. */
    mergeParams: boolean | undefined
    strict: boolean | undefined

    handle(req: IncomingMessage, res: ServerResponse, callback: NextFunction): void
    /**
     * Register a callback for a named path parameter on this router.
     * Callbacks run in registration order before the matching layer's handlers.
     * They are local to this router and are not inherited by mounted routers.
     *
     * @param name The parameter name, without the `:` or `*` prefix.
     * @param fn Receives `(req, res, next, value, name)`.
     * @returns This router for chaining.
     */
    param(name: string, fn: RequestParamHandler): this
    route<R extends Path>(path: R): Route<R>

    /**
     * List routes and mounted routers in registration order, one entry per path.
     * Methods include `'*'` for `.all()` and implicit `HEAD` for `GET` routes.
     * Plain middleware is omitted; mounted routers are not traversed recursively.
     */
    listRoutes(): RouteInfo[]

    use: RouterMethod<this> & RouteModule.RouteMethod<this>

    all: RouterMethod<this>
    acl: RouterMethod<this>
    bind: RouterMethod<this>
    checkout: RouterMethod<this>
    connect: RouterMethod<this>
    copy: RouterMethod<this>
    delete: RouterMethod<this>
    get: RouterMethod<this>
    head: RouterMethod<this>
    link: RouterMethod<this>
    lock: RouterMethod<this>
    'm-search': RouterMethod<this>
    merge: RouterMethod<this>
    mkactivity: RouterMethod<this>
    mkcalendar: RouterMethod<this>
    mkcol: RouterMethod<this>
    move: RouterMethod<this>
    notify: RouterMethod<this>
    options: RouterMethod<this>
    patch: RouterMethod<this>
    post: RouterMethod<this>
    propfind: RouterMethod<this>
    proppatch: RouterMethod<this>
    purge: RouterMethod<this>
    put: RouterMethod<this>
    query: RouterMethod<this>
    rebind: RouterMethod<this>
    report: RouterMethod<this>
    search: RouterMethod<this>
    source: RouterMethod<this>
    subscribe: RouterMethod<this>
    trace: RouterMethod<this>
    unbind: RouterMethod<this>
    unlink: RouterMethod<this>
    unlock: RouterMethod<this>
    unsubscribe: RouterMethod<this>
  }

  interface RouterConstructor {
    (options?: RouterOptions): Router
    new (options?: RouterOptions): Router
    Route: typeof RouteModule
  }
}
