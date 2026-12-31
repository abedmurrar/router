const assert = require('node:assert')
const { it, describe } = require('node:test')
const Router = require('..')
const utils = require('./support/utils')

const createServer = utils.createServer
const request = utils.request

describe('OPTIONS', function () {
  it('should respond with defined routes', function (t, done) {
    const router = Router()
    const server = createServer(router)

    router.delete('/', saw)
    router.get('/users', saw)
    router.post('/users', saw)
    router.put('/users', saw)

    request(server).options('/users').expect('Allow', 'GET, HEAD, POST, PUT').expect(200, 'GET, HEAD, POST, PUT', done)
  })

  it('should not contain methods multiple times', function (t, done) {
    const router = Router()
    const server = createServer(router)

    router.delete('/', saw)
    router.get('/users', saw)
    router.put('/users', saw)
    router.get('/users', saw)

    request(server).options('/users').expect('GET, HEAD, PUT').expect('Allow', 'GET, HEAD, PUT', done)
  })

  it('should not include "all" routes', function (t, done) {
    const router = Router()
    const server = createServer(router)

    router.get('/', saw)
    router.get('/users', saw)
    router.put('/users', saw)
    router.all('/users', sethit(1))

    request(server)
      .options('/users')
      .expect('x-fn-1', 'hit')
      .expect('Allow', 'GET, HEAD, PUT')
      .expect(200, 'GET, HEAD, PUT', done)
  })

  it('should not respond if no matching path', function (t, done) {
    const router = Router()
    const server = createServer(router)

    router.get('/users', saw)

    request(server).options('/').expect(404, done)
  })

  it('should do nothing with explicit options route', function (t, done) {
    const router = Router()
    const server = createServer(router)

    router.get('/users', saw)
    router.options('/users', saw)

    request(server).options('/users').expect(200, 'saw OPTIONS /users', done)
  })

  // a client refuses both
  it('should have no Content-Length with a Transfer-Encoding', function (t, done) {
    const router = Router()
    const server = createServer(function (req, res, next) {
      res.setHeader('Transfer-Encoding', 'chunked')
      router(req, res, next)
    })

    router.get('/users', saw)

    request(server)
      .options('/users')
      .expect(function (res) {
        assert.ok(!('content-length' in res.headers))
      })
      .expect('Allow', 'GET, HEAD')
      .expect(200, 'GET, HEAD', done)
  })

  describe('when error occurs in respone handler', function () {
    it('should pass error to callback', function (t, done) {
      const router = Router()
      const server = createServer(function hander(req, res, next) {
        res.writeHead(200)
        router(req, res, function (err) {
          res.end(String(Boolean(err)))
        })
      })

      router.get('/users', saw)

      request(server).options('/users').expect(200, 'true', done)
    })
  })
})

function saw(req, res) {
  const msg = 'saw ' + req.method + ' ' + req.url
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/plain')
  res.end(msg)
}

function sethit(num) {
  const name = 'x-fn-' + String(num)
  return function hit(req, res, next) {
    res.setHeader(name, 'hit')
    next()
  }
}
