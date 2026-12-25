/*!
 * router
 * Copyright(c) 2013 Roman Shtylman
 * Copyright(c) 2014-2022 Douglas Christopher Wilson
 * MIT Licensed
 */

'use strict'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  Layer as RouterLayer,
  Params as RouterParams,
  Request as RouterRequest,
  Response as RouterResponse
} from '../index'
import type { RouterRequest as InternalRequest } from './symbols'

/**
 * Module dependencies.
 *
 * Loaded with `require` and typed with `typeof import(...)`, so the compiled
 * output calls them directly, with no interop helpers in between.
 * @private
 */

const debug = (require('debug') as typeof import('debug'))('router:route')
const Layer = require('./layer') as typeof import('./layer')
const { METHODS } = require('node:http') as typeof import('node:http')

/**
 * Module variables.
 * @private
 */

const slice = Array.prototype.slice
const flatten = Array.prototype.flat
const methods = METHODS.map((method) => method.toLowerCase()) as Route.Method[]

/**
 * Expose `Route`.
 *
 * `export =` compiles to `module.exports = Route` alone, which tsc puts at
 * the end of the file; 2.3.0 assigns it here. Nothing runs while the module
 * loads that could read it earlier. A file with an ES `export` (even of
 * types only) would also get tsc's `__esModule` marker; 2.3.0 has none.
 */

/**
 * Initialize `Route` with the given `path`,
 *
 * `Route` is a function expression typed as lib/route.d.ts's constructor,
 * with the prototype it gives routes; nothing calls it before this line.
 *
 * @param {String} path
 * @api private
 */

const Route = function Route(this: Route.Route, path: Route.Path): void {
  debug('new %o', path)
  this.path = path
  this.stack = []

  // route handlers for various http methods
  this.methods = Object.create(null)
} as unknown as Route.RouteConstructor & { prototype: Route.Route }
export = Route

/**
 * @private
 */

Route.prototype._handlesMethod = function _handlesMethod(this: Route.Route, method: string): boolean {
  if (this.methods._all) {
    return true
  }

  // normalize name
  let name = typeof method === 'string' ? method.toLowerCase() : method

  if (name === 'head' && !this.methods.head) {
    name = 'get'
  }

  return Boolean(this.methods[name])
}

/**
 * @param {boolean} [includeAll=false] include a wildcard for `.all()` handlers
 * @return {array} supported HTTP methods
 * @private
 */

Route.prototype._methods = function _methods(this: Route.Route, includeAll?: boolean): string[] {
  const methods: string[] = []

  for (const method of Object.keys(this.methods)) {
    if (method === '_all') {
      if (includeAll) {
        methods.push('*')
      }
    } else {
      methods.push(method.toUpperCase())
    }
  }

  // append automatic head
  if (this.methods.get && !this.methods.head) {
    methods.push('HEAD')
  }

  return methods
}

/**
 * dispatch req, res into this route
 *
 * @private
 */

Route.prototype.dispatch = function dispatch(
  this: Route.Route,
  req: InternalRequest,
  res: RouterResponse,
  done: Route.NextFunction
): void {
  let idx = 0
  const stack = this.stack
  let sync = 0

  if (stack.length === 0) {
    return done()
  }

  let method = typeof req.method === 'string' ? req.method.toLowerCase() : req.method

  if (method === 'head' && !this.methods.head) {
    method = 'get'
  }

  req.route = this

  next()

  function next(err?: unknown): void | NodeJS.Immediate {
    // signal to exit route
    if (err && err === 'route') {
      return done()
    }

    // signal to exit router
    if (err && err === 'router') {
      return done(err)
    }

    // no more matching layers
    if (idx >= stack.length) {
      return done(err)
    }

    // max sync stack
    if (++sync > 100) {
      return setImmediate(next, err)
    }

    let layer!: RouterLayer
    let match: boolean | undefined

    // find next matching layer
    while (match !== true && idx < stack.length) {
      layer = stack[idx++] as RouterLayer
      match = !layer.method || layer.method === method
    }

    // no match
    if (match !== true) {
      return done(err)
    }

    if (err) {
      layer.handleError(err, req, res, next)
    } else {
      layer.handleRequest(req, res, next)
    }

    sync = 0
  }
}

/**
 * Add a handler for all HTTP verbs to this route.
 *
 * Behaves just like middleware and can respond or call `next`
 * to continue processing.
 *
 * You can use multiple `.all` call to add multiple handlers.
 *
 *   function check_something(req, res, next){
 *     next()
 *   }
 *
 *   function validate_user(req, res, next){
 *     next()
 *   }
 *
 *   route
 *   .all(validate_user)
 *   .all(check_something)
 *   .get(function(req, res, next){
 *     res.send('hello world')
 *   })
 *
 * @param {array|function} handler
 * @return {Route} for chaining
 * @api public
 */

Route.prototype.all = function all(this: Route.Route, handler: unknown): Route.Route {
  const callbacks: unknown[] = flatten.call(slice.call(arguments), Infinity)

  if (callbacks.length === 0) {
    throw new TypeError('argument handler is required')
  }

  for (let i = 0; i < callbacks.length; i++) {
    const fn = callbacks[i]

    if (typeof fn !== 'function') {
      throw new TypeError('argument handler must be a function')
    }

    const layer = Layer('/', {}, fn as Route.Handler<any>)
    layer.method = undefined

    this.methods._all = true
    this.stack.push(layer)
  }

  return this
}

methods.forEach(function (method) {
  Route.prototype[method] = function (this: Route.Route, handler: unknown): Route.Route {
    const callbacks: unknown[] = flatten.call(slice.call(arguments), Infinity)

    if (callbacks.length === 0) {
      throw new TypeError('argument handler is required')
    }

    for (let i = 0; i < callbacks.length; i++) {
      const fn = callbacks[i]

      if (typeof fn !== 'function') {
        throw new TypeError('argument handler must be a function')
      }

      debug('%s %s', method, this.path)

      const layer = Layer('/', {}, fn as Route.Handler<any>)
      layer.method = method

      this.methods[method] = true
      this.stack.push(layer)
    }

    return this
  }
})

/**
 * The types this module exports, merged with the constructor (types only,
 * so nothing is emitted for them): lib/route.d.ts's, the same text, which
 * test/types.ts checks against it both ways.
 * @public
 */

declare namespace Route {
  /**
   * Call `next()` to continue to the next handler.
   * In a route handler, `next('route')` skips the remaining handlers of that route.
   * `next('router')` exits the current router and invokes its completion callback.
   * Other truthy arguments enter error handling; falsy arguments continue normally.
   */
  type NextFunction = (err?: any) => void

  type Params = RouterParams
  type Request<P = Params> = RouterRequest<P>
  type Response = RouterResponse
  type Layer = RouterLayer

  type RequestHandler<P = Params> = (req: Request<P>, res: Response, next: NextFunction) => unknown
  type ErrorRequestHandler<P = Params> = (err: any, req: Request<P>, res: Response, next: NextFunction) => unknown

  type Handler<P = Params> = RequestHandler<P> | ErrorRequestHandler<P>
  type HandlerArg<F extends Handler<any> = Handler> = F | ReadonlyArray<HandlerArg<F>>

  type NestedStringPath = string | ReadonlyArray<NestedStringPath>
  type Path = string | RegExp | ReadonlyArray<RegExp | NestedStringPath>

  // Follow the route parameter inference used by @types/express-serve-static-core.
  type RemoveTail<S extends string, Tail extends string> = S extends `${infer P}${Tail}` ? P : S
  type GetRouteParameter<S extends string> = RemoveTail<
    RemoveTail<RemoveTail<S, `/${string}`>, `-${string}`>,
    `.${string}`
  >

  type RouteParameters<R extends Path> = R extends string
    ? R extends `${infer Required}{${infer Optional}}${infer Next}`
      ? ParseRouteParameters<Required> & Partial<ParseRouteParameters<Optional>> & RouteParameters<Next>
      : ParseRouteParameters<R>
    : Params

  type ParseRouteParameters<R extends string> = string extends R
    ? Params
    : R extends `${string}:${infer Rest}`
      ? (GetRouteParameter<Rest> extends never ? Params : { [P in GetRouteParameter<Rest>]: string }) &
          (Rest extends `${GetRouteParameter<Rest>}${infer Next}` ? RouteParameters<Next> : unknown)
      : R extends `${string}*${infer Rest}`
        ? (GetRouteParameter<Rest> extends never ? Params : { [P in GetRouteParameter<Rest>]: string[] }) &
            (Rest extends `${GetRouteParameter<Rest>}${infer Next}` ? RouteParameters<Next> : unknown)
        : {}

  type RouteMethod<T, DefaultParams = Params> = {
    <F extends Handler<any> = RequestHandler<DefaultParams>>(
      handler: HandlerArg<F>,
      ...handlers: Array<HandlerArg<F>>
    ): T
    <P = DefaultParams>(handler: HandlerArg<RequestHandler<P>>, ...handlers: Array<HandlerArg<RequestHandler<P>>>): T
    <P = DefaultParams>(handler: HandlerArg<Handler<P>>, ...handlers: Array<HandlerArg<Handler<P>>>): T
  }

  type Method =
    | 'acl'
    | 'bind'
    | 'checkout'
    | 'connect'
    | 'copy'
    | 'delete'
    | 'get'
    | 'head'
    | 'link'
    | 'lock'
    | 'm-search'
    | 'merge'
    | 'mkactivity'
    | 'mkcalendar'
    | 'mkcol'
    | 'move'
    | 'notify'
    | 'options'
    | 'patch'
    | 'post'
    | 'propfind'
    | 'proppatch'
    | 'purge'
    | 'put'
    | 'query'
    | 'rebind'
    | 'report'
    | 'search'
    | 'source'
    | 'subscribe'
    | 'trace'
    | 'unbind'
    | 'unlink'
    | 'unlock'
    | 'unsubscribe'

  type MethodHandlers<T> = { [M in Method | 'all']: RouteMethod<T> }

  interface Route<R extends Path = Path> {
    path: R
    stack: Layer[]
    methods: Record<string, boolean>

    _handlesMethod(method: string): boolean
    /** Include `'*'` for `.all()` handlers when `includeAll` is true. */
    _methods(includeAll?: boolean): string[]
    dispatch(req: IncomingMessage, res: ServerResponse, done: NextFunction): void

    all: RouteMethod<this, RouteParameters<R>>
    acl: RouteMethod<this, RouteParameters<R>>
    bind: RouteMethod<this, RouteParameters<R>>
    checkout: RouteMethod<this, RouteParameters<R>>
    connect: RouteMethod<this, RouteParameters<R>>
    copy: RouteMethod<this, RouteParameters<R>>
    delete: RouteMethod<this, RouteParameters<R>>
    get: RouteMethod<this, RouteParameters<R>>
    head: RouteMethod<this, RouteParameters<R>>
    link: RouteMethod<this, RouteParameters<R>>
    lock: RouteMethod<this, RouteParameters<R>>
    'm-search': RouteMethod<this, RouteParameters<R>>
    merge: RouteMethod<this, RouteParameters<R>>
    mkactivity: RouteMethod<this, RouteParameters<R>>
    mkcalendar: RouteMethod<this, RouteParameters<R>>
    mkcol: RouteMethod<this, RouteParameters<R>>
    move: RouteMethod<this, RouteParameters<R>>
    notify: RouteMethod<this, RouteParameters<R>>
    options: RouteMethod<this, RouteParameters<R>>
    patch: RouteMethod<this, RouteParameters<R>>
    post: RouteMethod<this, RouteParameters<R>>
    propfind: RouteMethod<this, RouteParameters<R>>
    proppatch: RouteMethod<this, RouteParameters<R>>
    purge: RouteMethod<this, RouteParameters<R>>
    put: RouteMethod<this, RouteParameters<R>>
    query: RouteMethod<this, RouteParameters<R>>
    rebind: RouteMethod<this, RouteParameters<R>>
    report: RouteMethod<this, RouteParameters<R>>
    search: RouteMethod<this, RouteParameters<R>>
    source: RouteMethod<this, RouteParameters<R>>
    subscribe: RouteMethod<this, RouteParameters<R>>
    trace: RouteMethod<this, RouteParameters<R>>
    unbind: RouteMethod<this, RouteParameters<R>>
    unlink: RouteMethod<this, RouteParameters<R>>
    unlock: RouteMethod<this, RouteParameters<R>>
    unsubscribe: RouteMethod<this, RouteParameters<R>>
  }

  interface RouteConstructor {
    new <R extends Path>(path: R): Route<R>
  }
}
