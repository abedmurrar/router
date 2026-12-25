const { it, describe } = require('node:test')
const Router = require('..')
const utils = require('./support/utils')

const createServer = utils.createServer
const rawrequest = utils.rawrequest

describe('FQDN url', function () {
  it('should not obscure FQDNs', function (t, done) {
    const router = new Router()
    const server = createServer(router)

    router.use(saw)

    rawrequest(server).get('http://example.com/foo').expect(200, 'saw GET http://example.com/foo', done)
  })

  it('should strip/restore FQDN req.url', function (t, done) {
    const router = new Router()
    const server = createServer(router)

    router.use('/blog', setsaw(1))
    router.use(saw)

    rawrequest(server)
      .get('http://example.com/blog/post/1')
      .expect('x-saw-1', 'GET http://example.com/post/1')
      .expect(200, 'saw GET http://example.com/blog/post/1', done)
  })

  // Not in router 2.3.0's tests (added by the fork, which has 100% branch
  // coverage): an FQDN req.url with a query string
  it('should strip/restore FQDN req.url with a query string', function (t, done) {
    const router = new Router()
    const server = createServer(router)

    router.use('/blog', setsaw(1))
    router.use(saw)

    rawrequest(server)
      .get('http://example.com/blog/post/1?ref=http://example.org/')
      .expect('x-saw-1', 'GET http://example.com/post/1?ref=http://example.org/')
      .expect(200, 'saw GET http://example.com/blog/post/1?ref=http://example.org/', done)
  })

  it('should ignore FQDN in search', function (t, done) {
    const router = new Router()
    const server = createServer(router)

    router.use('/proxy', setsaw(1))
    router.use(saw)

    rawrequest(server)
      .get('/proxy?url=http://example.com/blog/post/1')
      .expect('x-saw-1', 'GET /?url=http://example.com/blog/post/1')
      .expect(200, 'saw GET /proxy?url=http://example.com/blog/post/1', done)
  })

  it('should ignore FQDN in path', function (t, done) {
    const router = new Router()
    const server = createServer(router)

    router.use('/proxy', setsaw(1))
    router.use(saw)

    rawrequest(server)
      .get('/proxy/http://example.com/blog/post/1')
      .expect('x-saw-1', 'GET /http://example.com/blog/post/1')
      .expect(200, 'saw GET /proxy/http://example.com/blog/post/1', done)
  })
})

function setsaw(num) {
  const name = 'x-saw-' + String(num)
  return function hit(req, res, next) {
    res.setHeader(name, req.method + ' ' + req.url)
    next()
  }
}

function saw(req, res) {
  const msg = 'saw ' + req.method + ' ' + req.url
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/plain')
  res.end(msg)
}
