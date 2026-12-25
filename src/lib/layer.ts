/*!
 * router
 * Copyright(c) 2013 Roman Shtylman
 * Copyright(c) 2014-2022 Douglas Christopher Wilson
 * MIT Licensed
 */

'use strict'

import type { MatchFunction, MatchResult } from 'path-to-regexp'
import type Router = require('../index')
import type { RouterRequest } from './symbols'
import type { TraceContext } from './tracing'

/**
 * Module dependencies.
 *
 * Loaded with `require` and typed with `typeof import(...)`, so the compiled
 * output calls them directly, with no interop helpers in between.
 * @private
 */

const isPromise = require('is-promise') as typeof import('is-promise').default
const pathRegexp = require('path-to-regexp') as typeof import('path-to-regexp')
const debug = (require('debug') as typeof import('debug'))('router:layer')
const deprecate = (require('depd') as typeof import('depd'))('router')
const { matchedRoute } = require('./symbols') as typeof import('./symbols')
const { publishEnd, recordThrown, requestChannel, shouldTrace, traceAsyncEnd, wrapNext } =
  require('./tracing') as typeof import('./tracing')

/**
 * Module variables.
 * @private
 */

const TRAILING_SLASH_REGEXP = /\/+$/
const MATCHING_GROUP_REGEXP = /\((?:\?<(.*?)>)?(?!\?)/g

/**
 * Expose `Layer`.
 *
 * `export =` compiles to `module.exports = Layer` alone, which tsc puts at
 * the end of the file; 2.3.0 assigns it here. Nothing runs while the module
 * loads that could read it earlier. A file with an ES `export` (even of
 * types only) would also get tsc's `__esModule` marker; 2.3.0 has none.
 */

/**
 * `Layer` is a function expression typed as a constructor that can also be
 * called without `new`, as 2.3.0's function declaration is used; nothing
 * calls it before this line.
 */

const Layer = function Layer(
  this: Router.Layer,
  path: Router.Path,
  options: Layer.LayerOptions | undefined,
  fn: Router.Handler<any>
): Router.Layer | void {
  if (!(this instanceof Layer)) {
    return new (Layer as Layer.LayerConstructor)(path, options, fn)
  }

  debug('new %o', path)
  const opts = options || {}

  this.handle = fn
  this.name = fn.name || '<anonymous>'
  // flat unnests nested path arrays and snapshots the caller's array
  this.rawPath = Array.isArray(path) ? path.flat(Infinity) : (path as string | RegExp)
  this.slash = path === '/' && opts.end === false

  function matcher(_path: string | RegExp): MatchFunction<Router.Params> {
    if (_path instanceof RegExp) {
      const keys: Array<{ name: string | number; offset: number }> = []
      let name = 0
      let m: RegExpExecArray | null
      // eslint-disable-next-line no-cond-assign
      while ((m = MATCHING_GROUP_REGEXP.exec(_path.source))) {
        keys.push({
          name: m[1] || name++,
          offset: m.index
        })
      }

      return function regexpMatcher(p: string): MatchResult<Router.Params> | false {
        const match = _path.exec(p)
        if (!match) {
          return false
        }

        const params: Router.Params = {}
        for (let i = 1; i < match.length; i++) {
          const key = keys[i - 1] as { name: string | number; offset: number }
          const prop = key.name
          const val = decodeParam(match[i])

          if (val !== undefined) {
            params[prop] = val
          }
        }

        return {
          params,
          path: match[0]
        }
      }
    }

    return pathRegexp.match(opts.strict ? _path : loosen(_path), {
      sensitive: opts.sensitive,
      end: opts.end,
      trailing: !opts.strict,
      decode: decodeParam
    } as Parameters<typeof pathRegexp.match>[1])
  }
  this.matchers = Array.isArray(this.rawPath) ? this.rawPath.map(matcher) : [matcher(path as string | RegExp)]
} as unknown as Layer.LayerConstructor
export = Layer

/**
 * Handle the error for the layer.
 *
 * @param {Error} error
 * @param {Request} req
 * @param {Response} res
 * @param {function} next
 * @api private
 */

Layer.prototype.handleError = function handleError(
  this: Router.Layer,
  error: unknown,
  req: RouterRequest,
  res: Router.Response,
  next: Router.NextFunction
): void {
  const fn = this.handle as Router.ErrorRequestHandler<any>

  if (fn.length !== 4) {
    // not a standard error handler
    return next(error)
  }

  if (!shouldTrace(requestChannel)) {
    try {
      // invoke function
      const ret = handlePromise(fn(error, req, res, next))

      // wait for returned promise
      if (ret) {
        ret.then(noop, function (error: unknown) {
          next(error || new Error('Rejected promise'))
        })
      }
    } catch (err) {
      next(err)
    }
    return
  }

  invokeWithTrace(
    function (wrappedNext) {
      return fn(error, req, res, wrappedNext)
    },
    {
      req,
      res,
      incomingError: error,
      layer: this,
      handler: fn,
      route: req[matchedRoute],
      errorHandler: true
    },
    next
  )
}

/**
 * Handle the request for the layer.
 *
 * @param {Request} req
 * @param {Response} res
 * @param {function} next
 * @api private
 */

Layer.prototype.handleRequest = function handleRequest(
  this: Router.Layer,
  req: RouterRequest,
  res: Router.Response,
  next: Router.NextFunction
): void {
  const fn = this.handle as Router.RequestHandler<any>

  if (fn.length > 3) {
    // not a standard request handler
    return next()
  }

  // Skip tracing for route dispatch wrappers (this.route is only set on the
  // internal layer that calls route.dispatch); the user handlers inside the
  // route are traced individually. Also skip when there are no subscribers,
  // to avoid allocating a context object on every request.
  if (this.route || !shouldTrace(requestChannel)) {
    try {
      // invoke function
      const ret = handlePromise(fn(req, res, next))

      // wait for returned promise
      if (ret) {
        ret.then(noop, function (error: unknown) {
          next(error || new Error('Rejected promise'))
        })
      }
    } catch (err) {
      next(err)
    }
    return
  }

  invokeWithTrace(
    function (wrappedNext) {
      return fn(req, res, wrappedNext)
    },
    {
      req,
      res,
      layer: this,
      handler: fn,
      route: req[matchedRoute]
    },
    next
  )
}

/**
 * Invoke a handler wrapped in the request TracingChannel. Only called when the
 * channel has subscribers, so ctx is always present.
 * @private
 */

function invokeWithTrace(
  exec: (wrappedNext: Router.NextFunction) => unknown,
  ctx: TraceContext,
  next: Router.NextFunction
): void {
  const wrappedNext = wrapNext(ctx, next)
  let settled = false

  // runStores fires `start` and sets the async context. Synchronous layers
  // emit only start/end. All outcomes flow through wrappedNext to keep signal
  // filtering and dedup in one place.
  requestChannel.start.runStores(ctx, function () {
    let out: PromiseLike<unknown> | void
    try {
      const ret = exec(wrappedNext)
      out = handlePromise(ret)
      // Same as tracePromise, a promise only gets its result once it resolves
      if (!out) ctx.result = ret
    } catch (err) {
      // A sync throw is forwarded verbatim, so a falsy value keeps routing
      // exactly as the untraced path does.
      wrappedNext(err)
      recordThrown(ctx, err, true)
      publishEnd(ctx, false)
      return
    }

    publishEnd(ctx, Boolean(out))
    if (!out) return

    try {
      out.then(
        function (value) {
          // Same as tracePromise, only the first outcome settles the trace
          if (settled) return
          settled = true
          ctx.result = value
          traceAsyncEnd(ctx)
        },
        function (err: unknown) {
          // A rejected promise is an error even when the reason is falsy;
          // normalize it to the error the router forwards to next().
          rejected(err || new Error('Rejected promise'))
        }
      )
    } catch (err) {
      // Same as tracePromise, a `then` that throws is a rejection, forwarded
      // verbatim as the untraced path does
      rejected(err)
    }
  })

  function rejected(err: unknown): void {
    // Routing still gets every outcome, as the untraced path does
    wrappedNext(err)
    if (settled) return
    settled = true
    recordThrown(ctx, err, false)
    traceAsyncEnd(ctx)
  }
}

/**
 * Passed to then() instead of null, since some thenables call their callbacks
 * without checking, and the traced path always passes a function.
 *
 * @private
 */

function noop(): void {}

/**
 * If the return value is a promise, validate it and return it.
 * @private
 */

function handlePromise(ret: unknown): PromiseLike<unknown> | void {
  if (isPromise(ret)) {
    if (!(ret instanceof Promise)) {
      deprecate('handlers that are Promise-like are deprecated, use a native Promise instead')
    }
    return ret
  }
}

/**
 * Return the matched values without storing request state on the layer.
 *
 * @param {String} path
 * @return {Object|false}
 * @api private
 */

Layer.prototype.match = function match(this: Router.Layer, path: string | null | undefined): Router.LayerMatch | false {
  let match: MatchResult<Router.Params> | false | undefined
  let i = 0

  if (path != null) {
    // fast path non-ending match for / (any path matches)
    if (this.slash) {
      return { params: {}, path: '', keys: [], pattern: this.rawPath as string }
    }

    while (!match && i < this.matchers.length) {
      // match the path
      match = (this.matchers[i] as MatchFunction<Router.Params>)(path)
      i++
    }
  }

  if (!match) {
    return false
  }

  return {
    params: match.params,
    path: match.path,
    keys: Object.keys(match.params),
    pattern: (Array.isArray(this.rawPath) ? this.rawPath[i - 1] : this.rawPath) as string | RegExp
  }
}

/**
 * Decode param value.
 *
 * @param {string} val
 * @return {string}
 * @private
 */

function decodeParam(val: string): string
function decodeParam(val: string | undefined): string | undefined
function decodeParam(val: string | undefined): string | undefined {
  if (typeof val !== 'string' || val.length === 0 || val.indexOf('%') === -1) {
    return val
  }

  try {
    return decodeURIComponent(val)
  } catch (err) {
    if (err instanceof URIError) {
      err.message = "Failed to decode param '" + val + "'"
      ;(err as HttpURIError).status = (err as HttpURIError).statusCode = 400
    }

    throw err
  }
}

/**
 * Loosens the given path for path-to-regexp matching.
 */
function loosen(path: string): string
function loosen(path: unknown): unknown {
  if (path instanceof RegExp || path === '/') {
    return path
  }

  // Layer flattens a path array and matches each entry on its own, so the
  // array case is never reached; it is 2.3.0's, and left out of coverage.
  /* node:coverage disable */
  return Array.isArray(path)
    ? path.map(function (p) {
        return loosen(p)
      })
    : String(path).replace(TRAILING_SLASH_REGEXP, '')
  /* node:coverage enable */
}

/**
 * The URIError decodeParam() throws, with the status it adds.
 * @private
 */

type HttpURIError = URIError & { status: number; statusCode: number }

/**
 * The types this module exports, merged with the constructor (types only,
 * so nothing is emitted for them). A layer is `Router.Layer`, which
 * index.d.ts declares.
 * @private
 */

declare namespace Layer {
  interface LayerOptions {
    sensitive?: boolean | undefined
    strict?: boolean | undefined
    end?: boolean | undefined
  }

  interface LayerConstructor {
    new (path: Router.Path, options: LayerOptions | undefined, fn: Router.Handler<any>): Router.Layer
    (path: Router.Path, options: LayerOptions | undefined, fn: Router.Handler<any>): Router.Layer
    prototype: Router.Layer
  }
}
