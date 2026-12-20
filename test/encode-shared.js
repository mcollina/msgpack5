'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

test('encodeShared produces the same bytes as encode', function (t) {
  const pack = msgpack({ mapExtension: 0x4d })
  const values = [
    null,
    true,
    42,
    -9007199254740991,
    'short',
    'x'.repeat(100000),
    Buffer.alloc(100000, 0x42),
    new Uint8Array([1, 2, 3]),
    [1, 'two', { three: true }],
    { nested: ['value', Buffer.from([4, 5, 6])] },
    new Map([['key', 'value'], [1, new Map([['nested', true]])]]),
    new Date(1700000000000)
  ]

  for (const value of values) {
    const expected = pack.encode(value)
    const encoded = pack.encodeShared(value)
    t.assert.ok(encoded.equals(expected))
    t.assert.deepStrictEqual(pack.decode(encoded), pack.decode(expected))
  }
})

test('encodeShared reuses its backing buffer', function (t) {
  const pack = msgpack()
  const first = pack.encodeShared({ value: Buffer.alloc(100000, 0x11) })
  const backing = first.buffer
  const copy = Buffer.from(first)

  const second = pack.encodeShared({ value: Buffer.alloc(100000, 0x22) })

  t.assert.strictEqual(second.buffer, backing)
  t.assert.notDeepStrictEqual(first, copy, 'the previous result is invalidated')
  t.assert.deepStrictEqual(pack.decode(second), { value: Buffer.alloc(100000, 0x22) })
})

test('encodeShared grows once and reuses the larger buffer', function (t) {
  const pack = msgpack()
  const small = pack.encodeShared('small')
  const smallBacking = small.buffer

  const large = pack.encodeShared('x'.repeat(200000))
  const largeBacking = large.buffer
  t.assert.notStrictEqual(largeBacking, smallBacking)
  t.assert.strictEqual(pack.decode(large), 'x'.repeat(200000))

  const next = pack.encodeShared('y'.repeat(200000))
  t.assert.strictEqual(next.buffer, largeBacking)
  t.assert.strictEqual(pack.decode(next), 'y'.repeat(200000))
})

test('encode does not invalidate an encodeShared result', function (t) {
  const pack = msgpack()
  const shared = pack.encodeShared({ shared: Buffer.alloc(10000, 0x42) })
  const copy = Buffer.from(shared)

  for (let i = 0; i < 100; i++) pack.encode({ regular: i, text: 'x'.repeat(i) })

  t.assert.ok(shared.equals(copy))
  t.assert.deepStrictEqual(pack.decode(shared), { shared: Buffer.alloc(10000, 0x42) })
})

test('encodeShared buffers belong to their msgpack instance', function (t) {
  const first = msgpack()
  const second = msgpack()

  const a = first.encodeShared('a'.repeat(10000))
  const b = second.encodeShared('b'.repeat(10000))

  t.assert.notStrictEqual(a.buffer, b.buffer)
  t.assert.strictEqual(first.decode(a), 'a'.repeat(10000))
  t.assert.strictEqual(second.decode(b), 'b'.repeat(10000))
})

test('extension encoders may call encodeShared recursively', function (t) {
  const pack = msgpack()

  function Envelope (value) {
    this.value = value
  }

  pack.register(0x42, Envelope, function (envelope) {
    return pack.encodeShared(envelope.value)
  }, function (buf) {
    return new Envelope(pack.decode(buf))
  })

  const value = new Envelope({ before: 'a', nested: new Envelope('x'.repeat(10000)), after: 'b' })
  const shared = pack.encodeShared(value)
  t.assert.deepStrictEqual(pack.decode(shared), value)

  const regular = pack.encode(value)
  const copy = Buffer.from(regular)
  pack.encodeShared('overwrite the shared buffer')
  t.assert.ok(regular.equals(copy))
  t.assert.deepStrictEqual(pack.decode(regular), value)
})

test('encodeShared recovers after an encoding error', function (t) {
  const pack = msgpack()

  t.assert.throws(function () {
    pack.encodeShared(['partial', 'x'.repeat(10000), Symbol('nope')])
  })

  const encoded = pack.encodeShared({ recovered: true })
  t.assert.deepStrictEqual(pack.decode(encoded), { recovered: true })
})
