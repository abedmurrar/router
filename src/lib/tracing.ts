/*!
 * router
 * MIT Licensed
 */

'use strict'

import type { TracingChannel } from 'node:diagnostics_channel'
import type Router = require('../index')
import type { RouterRequest } from './symbols'

/**
 * Module dependencies.
 *
 * Loaded with `require` and typed with `typeof import(...)`, so the compiled
 * output calls them directly, with no interop helpers in between.
 * @private
 */

const dc = require('node:diagnostics_channel') as typeof import('node:diagnostics_channel')
const isPromise = require('is-promise') as typeof import('is-promise').default
const callParam = require('./param') as typeof import('./param')

const requestChannel = dc.tracingChannel && dc.tracingChannel<unknown, tracing.TraceContext>('express.router.request')

// Share error identity tracking across callbacks and router boundaries. Keep
// the registered symbol compatible with separately installed copies of router.
const seenErrors = Symbol.for('router.tracing.publishedErrors')

/**
 * Module exports.
 *
 * The exports object itself, as in 2.3.0, which `export =` (compiled to
 * `module.exports = tracing`, at the end of the file) puts back unchanged.
 * A file with an ES `export` (even of types only) would also get tsc's
 * `__esModule` marker, which `import` then lists as a name; 2.3.0 has none.
 * Node's `import` finds the names in the `exports.publishEnd =` lines, as in
 * 2.3.0.
 * @private
 */

const tracing = exports as {
  publishEnd: typeof publishEnd
  recordError: typeof recordError
  recordThrown: typeof recordThrown
  requestChannel: typeof requestChannel
  shouldTrace: typeof shouldTrace
  traceAsyncEnd: typeof traceAsyncEnd
  traceParam: typeof traceParam
  wrapNext: typeof wrapNext
}
export = tracing

exports.publishEnd = publishEnd
exports.recordError = recordError
exports.recordThrown = recordThrown
exports.requestChannel = requestChannel
exports.shouldTrace = shouldTrace
exports.traceAsyncEnd = traceAsyncEnd
exports.traceParam = traceParam
exports.wrapNext = wrapNext

// TracingChannel#hasSubscribers is undefined before Node 20.13/22.
function shouldTrace(ch: TracingChannel<unknown, tracing.TraceContext>): boolean {
  return (
    Boolean(ch) &&
    (ch.start.hasSubscribers ||
      ch.end.hasSubscribers ||
      ch.asyncStart.hasSubscribers ||
      ch.asyncEnd.hasSubscribers ||
      ch.error.hasSubscribers)
  )
}

// Remember errors already observed, including those from untraced code or
// route matching. Only the first report from a traced invocation is published.
function recordError(req: RouterRequest, err: unknown): boolean {
  if (!err || isRoutingSignal(err)) return false

  let seen = req[seenErrors] as Set<unknown> | undefined
  if (!seen) {
    seen = req[seenErrors] = new Set()
  } else if (seen.has(err)) {
    return false
  }
  seen.add(err)
  return true
}

/**
 * `'route'` and `'router'` are routing signals, not errors.
 */
function isRoutingSignal(err: unknown): boolean {
  return err === 'route' || err === 'router'
}

/**
 * Record a throw or rejection on the context. A rethrown error isn't published
 * again, but the terminal event still needs it. A routing signal isn't an
 * error, so a sync one finishes like calling next('route') and returning.
 */
function recordThrown(ctx: tracing.TraceContext, err: unknown, sync: boolean): void {
  if (isRoutingSignal(err)) {
    if (sync) ctx.result = undefined

    return
  }
  if (!('error' in ctx)) ctx.error = err
}

/**
 * Forget an error an error handler has dealt with, so a later report of the
 * same object is published again.
 */
function forgetError(req: RouterRequest, err: unknown): void {
  const seen = req[seenErrors] as Set<unknown> | undefined
  if (seen) seen.delete(err)
}

function wrapNext(ctx: tracing.TraceContext, next: Router.NextFunction): Router.NextFunction {
  // An error received by an error handler did not originate there, even if
  // tracing was disabled at its origin. A replacement error is still reported.
  if (ctx.errorHandler) recordError(ctx.req, ctx.incomingError)

  return function wrappedNext(err?: unknown): void {
    // An error handler that recovers or replaces the error has handled it, so
    // the same object reported later in the request is a new failure.
    if (ctx.errorHandler && err !== ctx.incomingError) forgetError(ctx.req, ctx.incomingError)
    // Routing signals aren't errors. Report a real error once, at its origin,
    // before forwarding it to another callback, layer or enclosing router.
    if (err && recordError(ctx.req, err)) {
      ctx.error = err
      requestChannel.error.publish(ctx)
    }
    next(err)
  }
}

// An error reported before a promise is returned is published before `end`, so
// it's hidden during `end` to keep `result` or `error` there meaning done.
function publishEnd(ctx: tracing.TraceContext, async: boolean): void {
  if (!async || !('error' in ctx)) return requestChannel.end.publish(ctx)

  const error = ctx.error
  delete ctx.error
  requestChannel.end.publish(ctx)
  ctx.error = error
}

function traceAsyncEnd(ctx: tracing.TraceContext): void {
  // Scope completion to asyncStart's bound stores without scheduling more work.
  requestChannel.asyncStart.runStores(ctx, publishAsyncEnd, null, ctx)
}

function publishAsyncEnd(ctx: tracing.TraceContext): void {
  requestChannel.asyncEnd.publish(ctx)
}

// Wrap the shared parameter invocation with its tracing context and lifecycle.
function traceParam(
  fn: Router.RequestParamHandler,
  ctx: tracing.TraceContext,
  next: Router.NextFunction,
  value: unknown,
  name: string
): void {
  const wrappedNext = wrapNext(ctx, next)
  let async = false
  let ended = false
  let settled = false
  let early: (() => void) | undefined

  requestChannel.start.runStores(ctx, function () {
    try {
      callParam(invoke, ctx.req, ctx.res, wrappedNext, value, name, settle)
    } finally {
      publishEnd(ctx, async)
      ended = true
      if (early) early()
    }
  })

  // Same as layers, a throw skips the assignment so no result is set
  function invoke(
    req: Router.Request,
    res: Router.Response,
    next: Router.NextFunction,
    value: unknown,
    name: string
  ): unknown {
    let ret: unknown
    try {
      ret = fn(req, res, next, value, name)
    } catch (err) {
      recordThrown(ctx, err, true)
      throw err
    }
    async = isPromise(ret)
    if (!async) ctx.result = ret

    return ret
  }

  function settle(value: unknown, rejected?: boolean): void {
    // Same as tracePromise, only the first outcome settles the trace
    if (settled) return
    settled = true
    // Same as layers, a thenable that settles synchronously still settles after `end`
    if (!ended) {
      early = function () {
        finish(value, rejected)
      }

      return
    }
    finish(value, rejected)
  }

  function finish(value: unknown, rejected: boolean | undefined): void {
    if (!rejected) ctx.result = value
    else recordThrown(ctx, value, false)
    traceAsyncEnd(ctx)
  }
}

/**
 * The types this module exports, merged with the exports object (types
 * only, so nothing is emitted for them).
 * @private
 */

declare namespace tracing {
  /**
   * What a TracingChannel subscriber gets: the request, the response, the
   * layer and its handler, the matched route pattern, and for a parameter
   * callback the parameter name; for an error handler the error it receives.
   * `result` and `error` are the handler's outcome.
   */
  interface TraceContext {
    req: RouterRequest
    res: Router.Response
    layer: Router.Layer
    handler: Router.Handler<any> | Router.RequestParamHandler
    route: unknown
    param?: string
    incomingError?: unknown
    errorHandler?: boolean
    error?: unknown
    result?: unknown
  }
}
