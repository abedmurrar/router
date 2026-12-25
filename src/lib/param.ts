/*!
 * router
 * MIT Licensed
 */

'use strict'

import type Router = require('../index')

/**
 * Module dependencies.
 *
 * Loaded with `require` and typed with `typeof import(...)`, so the compiled
 * output calls them directly, with no interop helpers in between.
 * @private
 */

const isPromise = require('is-promise') as typeof import('is-promise').default
const deprecate = (require('depd') as typeof import('depd'))('router')

/**
 * Module exports.
 *
 * `export =` compiles to `module.exports = callParam` alone, which tsc puts
 * at the end of the file; 2.3.0 assigns it here, before the function
 * declaration, which is hoisted, so both export the same function. A file
 * with an ES `export` (even of types only) would also get tsc's
 * `__esModule` marker; 2.3.0 has none.
 * @private
 */

export = callParam

// Share invocation and promise handling between traced and untraced callbacks.
// A resolved promise may notify tracing, but does not call next(). onSettle gets
// the resolved value, or (reason, true) if the promise rejected.
function callParam(
  fn: Router.RequestParamHandler,
  req: Router.Request,
  res: Router.Response,
  next: Router.NextFunction,
  value: unknown,
  name: string,
  onSettle?: (value: unknown, rejected?: boolean) => void
): void {
  try {
    const ret: unknown = fn(req, res, next, value, name)
    if (isPromise(ret)) {
      if (!(ret instanceof Promise)) {
        deprecate('parameters that are Promise-like are deprecated, use a native Promise instead')
      }

      try {
        ret.then(onSettle || noop, function (err: unknown) {
          rejected(err || new Error('Rejected promise'))
        })
      } catch (err) {
        // A `then` that throws is a rejection, forwarded verbatim as before
        rejected(err)
      }
    }
  } catch (err) {
    next(err)
  }

  function rejected(err: unknown): void {
    next(err)
    if (onSettle) onSettle(err, true)
  }
}

/**
 * Passed to then() instead of null, since some thenables call their callbacks
 * without checking, and the traced path always passes a function.
 */
function noop(): void {}
