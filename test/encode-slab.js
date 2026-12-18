'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

// encode() writes small results into a slab shared by successive calls, and
// gives the larger ones a buffer of their own. The reference encodings below
// are copied as soon as they are made, so a later call cannot alter them.

test('successive results do not overlap', function (t) {
  const pack = msgpack()
  const results = []

  for (let i = 1; i <= 5000; i++) {
    const value = { i, text: 'x'.repeat(i % 97), list: [i, -i, i / 3] }
    const encoded = pack.encode(value)
    results.push({ value, encoded, copy: Buffer.from(encoded) })
  }

  let intact = true
  for (const { value, encoded, copy } of results) {
    if (!encoded.equals(copy)) intact = false
    t.assert.deepStrictEqual(pack.decode(encoded), value)
  }
  t.assert.ok(intact, 'no result was overwritten by a later one')
})

test('results of every size around the slab limits are intact', function (t) {
  const pack = msgpack()
  const sizes = [0, 1, 31, 32, 255, 256, 2040, 2045, 2046, 2047, 2048, 2049, 4096, 8180, 8189, 8190, 8192, 8193, 20000, 70000]
  const results = []

  for (let round = 0; round < 3; round++) {
    for (const size of sizes) {
      const value = 'a'.repeat(size)
      results.push({ value, encoded: pack.encode(value) })
      // Move on in the slab by a varying amount.
      results.push({ value: round, encoded: pack.encode(round) })
    }
  }

  for (const { value, encoded } of results) {
    t.assert.strictEqual(pack.decode(encoded), value)
  }
})

test('a large result has a buffer of its own', function (t) {
  const pack = msgpack()
  pack.encode('small')

  const encoded = pack.encode('a'.repeat(3000))
  t.assert.strictEqual(encoded.byteOffset, 0)
  t.assert.strictEqual(encoded.buffer.byteLength, encoded.length)
})

test('a value that does not fit in the rest of a slab is intact', function (t) {
  const pack = msgpack()

  for (let i = 0; i < 200; i++) {
    const value = { head: 'h'.repeat(i * 7 % 500), filler: 'f'.repeat(1500), big: -9007199254740991 + i, tail: [1, 2, 3] }
    t.assert.deepStrictEqual(pack.decode(pack.encode(value)), value)
  }
})

test('a map header is corrected after the writer moved to another buffer', function (t) {
  const pack = msgpack()
  const expected = Buffer.concat([
    Buffer.from([0x82, 0xa1, 0x61, 0xda, 0x07, 0xd0]),
    Buffer.alloc(2000, 0x78),
    Buffer.from([0xa1, 0x7a, 0x01])
  ])

  // Twenty keys need a three byte header, the two that remain a single byte.
  const value = { a: 'x'.repeat(2000) }
  for (let i = 0; i < 18; i++) value['skipped' + i] = undefined
  value.z = 1

  for (let i = 0; i < 20; i++) {
    t.assert.ok(pack.encode(value).equals(expected))
    // Leave less and less room in the slab.
    pack.encode('p'.repeat(i * 40))
  }

  const large = { a: 'x'.repeat(20000), skipped: undefined, z: 1 }
  t.assert.deepStrictEqual(pack.decode(pack.encode(large)), { a: large.a, z: 1 })
})

test('encoding from an extension encoder leaves the outer result intact', function (t) {
  const pack = msgpack()

  function Envelope (value) {
    this.value = value
  }

  pack.register(0x42, Envelope, function (envelope) {
    return pack.encode(envelope.value)
  }, function (buf) {
    return new Envelope(pack.decode(buf))
  })

  const value = ['before', new Envelope({ inner: ['a', new Envelope('deep'), 'b'] }), 'after', new Envelope('x'.repeat(3000)), 'end']
  const encoded = pack.encode(value)
  const copy = Buffer.from(encoded)
  const more = pack.encode(value)

  t.assert.ok(encoded.equals(copy), 'a later encode does not alter the result')
  t.assert.ok(more.equals(copy))
  t.assert.deepStrictEqual(pack.decode(encoded), value)
})

test('encoding carries on after an encode that threw', function (t) {
  const pack = msgpack()
  const before = pack.encode({ a: 1 })
  const copy = Buffer.from(before)

  t.assert.throws(function () {
    pack.encode(['partial', 'x'.repeat(100), undefined, Symbol('nope')])
  })
  t.assert.throws(function () {
    pack.encode(['x'.repeat(10000), Symbol('nope')])
  })

  t.assert.deepStrictEqual(pack.decode(pack.encode({ b: 2 })), { b: 2 })
  t.assert.ok(before.equals(copy))
})

test('Maps encoded as extensions are intact wherever they start in the slab', function (t) {
  const pack = msgpack({ mapExtension: 0x4d })
  const results = []

  // Sizes that stay in the slab, move to a new one, and leave it for a buffer
  // of their own while the entries are being written, with ext 8, 16 and 32
  // headers that are corrected after the move.
  for (let round = 0; round < 4; round++) {
    for (const size of [0, 1, 20, 100, 250, 600, 1500, 2100, 4000, 8100, 9000, 70000]) {
      const value = { before: round, map: new Map([['text', 'x'.repeat(size)], [size, new Map([['nested', [size]]])]]), after: 'tail' }
      const encoded = pack.encode(value)
      results.push({ value, encoded, copy: Buffer.from(encoded) })
      // Move on in the slab by a varying amount.
      results.push({ value: 'pad'.repeat(round * 7), encoded: pack.encode('pad'.repeat(round * 7)), copy: null })
    }
  }

  for (const { value, encoded, copy } of results) {
    if (copy !== null) t.assert.ok(encoded.equals(copy), 'not overwritten by a later result')
    t.assert.deepStrictEqual(pack.decode(encoded), value)
  }
})

test('long strings are intact wherever they start in the slab', function (t) {
  const pack = msgpack()
  const results = []

  // Long strings are written into the room the writer has left, and written
  // again after the writer has moved when they turn out not to fit.
  for (const filler of ['a', '\u00e9', '\u20ac', 'ab\u20ac', 'a'.repeat(200) + '\ud83d\ude00']) {
    for (const units of [256, 700, 1000, 2000, 2500, 2700, 4000, 8000, 8200, 30000]) {
      for (const prefix of [0, 1500, 5000]) {
        const text = filler.repeat(Math.ceil(units / filler.length)).slice(0, units)
        const value = { prefix: 'p'.repeat(prefix), text, after: [text, 1] }
        const encoded = pack.encode(value)
        results.push({ value, encoded, copy: Buffer.from(encoded) })
      }
    }
  }

  for (const { value, encoded, copy } of results) {
    t.assert.ok(encoded.equals(copy), 'not overwritten by a later result')
    const decoded = pack.decode(encoded)
    const text = Buffer.from(value.text).toString() // lone surrogates are replaced
    t.assert.strictEqual(decoded.prefix, value.prefix)
    t.assert.strictEqual(decoded.text, text)
    t.assert.strictEqual(decoded.after[0], text)
    t.assert.strictEqual(decoded.after[1], 1)
  }
})

test('a large result after large results starts in a buffer of its own', function (t) {
  const pack = msgpack()
  const first = pack.encode('x'.repeat(500000))
  const second = pack.encode('y'.repeat(500000))
  const small = pack.encode('small')

  t.assert.notStrictEqual(first.buffer, second.buffer)
  t.assert.strictEqual(pack.decode(first), 'x'.repeat(500000))
  t.assert.strictEqual(pack.decode(second), 'y'.repeat(500000))
  // The small result that follows does not keep a large buffer alive: at most
  // the pool that small Buffers come from, whose size depends on the Node.js
  // version.
  t.assert.strictEqual(pack.decode(small), 'small')
  t.assert.ok(small.buffer.byteLength < 100000, 'backing store is ' + small.buffer.byteLength + ' bytes')
  t.assert.strictEqual(pack.encode('small').buffer.byteLength, 8192, 'and the next one is back in a slab')
})
