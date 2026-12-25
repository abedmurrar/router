'use strict'

import type Router = require('../index')

/**
 * The symbol, in a constant of its own so that its type is the symbol itself
 * (a `unique symbol`); 2.3.0 writes it straight into `exports.matchedRoute`.
 * @private
 */

const matchedRoute: unique symbol = Symbol('router.tracing.matchedRoute')

/**
 * Module exports.
 *
 * The exports object itself, as in 2.3.0, which `export =` (compiled to
 * `module.exports = symbols`, at the end of the file) puts back unchanged.
 * A file with an ES `export` (even of types only) would also get tsc's
 * `__esModule` marker, which `import` then lists as a name; 2.3.0 has none.
 * Node's `import` finds the name in the `exports.matchedRoute =` line, as in
 * 2.3.0.
 * @private
 */

const symbols = exports as { matchedRoute: typeof matchedRoute }
export = symbols

// Shared by matching, tracing, and router state restoration within this copy.
exports.matchedRoute = matchedRoute

/**
 * The types this module exports, merged with the exports object (types
 * only, so nothing is emitted for them).
 * @private
 */

declare namespace symbols {
  /**
   * The request as the router's files read and write it: `url` read as a
   * string, and symbol-keyed state (`matchedRoute`, and tracing's set of the
   * errors it has seen). A destructured symbol loses its `unique symbol`
   * type, so the state is read through the index signature.
   */
  interface RouterRequest extends Router.Request<any> {
    url: string
    [key: symbol]: unknown
  }
}
