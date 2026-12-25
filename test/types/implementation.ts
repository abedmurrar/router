// The hand-written index.d.ts and lib/route.d.ts (2.3.0's declarations,
// which users compile against) and the types of the source in src/ must
// describe the same modules: each export is assignable to the other, and
// each type in their namespaces is the same type.
import Router = require('../..')
import Route = require('../../lib/route')
import type implementation = require('../../src/index')
import type routeImplementation = require('../../src/lib/route')

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

// the exports, both ways
type Implementation = typeof implementation
type RouteImplementation = typeof routeImplementation

const declared: typeof Router = null as unknown as Implementation
const implemented: Implementation = Router
const declaredRoute: typeof Route = null as unknown as RouteImplementation
const implementedRoute: RouteImplementation = Route
void [declared, implemented, declaredRoute, implementedRoute]

// index.d.ts's namespace and src/index.ts's
type P = { id: string }
type T = { marker: true }
const sameRouter: [
  Same<Router.NextFunction, implementation.NextFunction>,
  Same<Router.Params, implementation.Params>,
  Same<Router.Request, implementation.Request>,
  Same<Router.Request<P>, implementation.Request<P>>,
  Same<Router.Response, implementation.Response>,
  Same<Router.RequestHandler, implementation.RequestHandler>,
  Same<Router.RequestHandler<P>, implementation.RequestHandler<P>>,
  Same<Router.ErrorRequestHandler, implementation.ErrorRequestHandler>,
  Same<Router.ErrorRequestHandler<P>, implementation.ErrorRequestHandler<P>>,
  Same<Router.RequestParamHandler, implementation.RequestParamHandler>,
  Same<Router.Handler, implementation.Handler>,
  Same<Router.Handler<P>, implementation.Handler<P>>,
  Same<Router.HandlerArg, implementation.HandlerArg>,
  Same<Router.Method, implementation.Method>,
  Same<Router.Path, implementation.Path>,
  Same<Router.Route, implementation.Route>,
  Same<Router.Route<'/users/:id'>, implementation.Route<'/users/:id'>>,
  Same<Router.RouteParameters<'/users/:id{/:tab}/*rest'>, implementation.RouteParameters<'/users/:id{/:tab}/*rest'>>,
  Same<Router.MountedRouter, implementation.MountedRouter>,
  Same<Router.RouteInfo, implementation.RouteInfo>,
  Same<Router.LayerMatch, implementation.LayerMatch>,
  Same<Router.Layer, implementation.Layer>,
  Same<Router.RouterMethod<T>, implementation.RouterMethod<T>>,
  Same<Router.RouterOptions, implementation.RouterOptions>,
  Same<Router.MethodHandlers<T>, implementation.MethodHandlers<T>>,
  Same<Router.Router, implementation.Router>,
  Same<Router.RouterConstructor, implementation.RouterConstructor>
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true
]

// lib/route.d.ts's namespace and src/lib/route.ts's
const sameRoute: [
  Same<Route.NextFunction, routeImplementation.NextFunction>,
  Same<Route.Params, routeImplementation.Params>,
  Same<Route.Request<P>, routeImplementation.Request<P>>,
  Same<Route.Response, routeImplementation.Response>,
  Same<Route.Layer, routeImplementation.Layer>,
  Same<Route.RequestHandler<P>, routeImplementation.RequestHandler<P>>,
  Same<Route.ErrorRequestHandler<P>, routeImplementation.ErrorRequestHandler<P>>,
  Same<Route.Handler<P>, routeImplementation.Handler<P>>,
  Same<Route.HandlerArg, routeImplementation.HandlerArg>,
  Same<Route.NestedStringPath, routeImplementation.NestedStringPath>,
  Same<Route.Path, routeImplementation.Path>,
  Same<Route.RemoveTail<'/a/b', '/b'>, routeImplementation.RemoveTail<'/a/b', '/b'>>,
  Same<Route.GetRouteParameter<'id/more'>, routeImplementation.GetRouteParameter<'id/more'>>,
  Same<Route.RouteParameters<'/:a{-:b}.*c'>, routeImplementation.RouteParameters<'/:a{-:b}.*c'>>,
  Same<Route.ParseRouteParameters<'/:a/*b'>, routeImplementation.ParseRouteParameters<'/:a/*b'>>,
  Same<Route.RouteMethod<T>, routeImplementation.RouteMethod<T>>,
  Same<Route.Method, routeImplementation.Method>,
  Same<Route.MethodHandlers<T>, routeImplementation.MethodHandlers<T>>,
  Same<Route.Route, routeImplementation.Route>,
  Same<Route.Route<RegExp>, routeImplementation.Route<RegExp>>,
  Same<Route.RouteConstructor, routeImplementation.RouteConstructor>
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true
]
void [sameRouter, sameRoute]
