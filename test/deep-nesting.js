'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const msgpack = require('../')

// Plain Buffers are decoded recursively down to a fixed depth, and iteratively
// below it. These tests cross that depth, and check that both decoders agree.
const DEPTH = 300

function wrap (payload, depth) {
  return Buffer.concat([Buffer.alloc(depth, 0x91), payload])
}

function unwrap (value, depth) {
  for (let i = 0; i < depth; i++) value = value[0]
  return value
}

function str (value) {
  const bytes = Buffer.from(value)
  return Buffer.concat([Buffer.from([0xa0 | bytes.length]), bytes])
}

function payloads (pack) {
  const noop = console.warn
  console.warn = function () {}
  try {
    return [
      pack.encode({
        nil: null,
        yes: true,
        no: false,
        ints: [0, 127, 128, 255, 256, 65535, 65536, 4294967295, 4294967296, 9007199254740991],
        negatives: [-1, -32, -33, -128, -129, -32768, -32769, -2147483648, -2147483649, -9007199254740991],
        floats: [0.5, 1.1, -3.25, 1e300],
        short: 'hello',
        accented: 'héllo',
        long: 'x'.repeat(40),
        str16: 'y'.repeat(300),
        str32: 'z'.repeat(70000),
        bin: Buffer.from('binary'),
        bin16: Buffer.alloc(300, 1),
        bin32: Buffer.alloc(70000, 2),
        date: new Date(1700000000000),
        fractional: new Date(1700000000123),
        empty: {},
        none: [],
        array16: new Array(20).fill(7),
        nested: { a: { b: { c: [1, [2, [3]]] } } },
        ['k'.repeat(40)]: 'long key'
      }),
      pack.encode(new Map([['b', 1], ['10', 2], ['a', 3], [5, 4], ['c', 5]])),
      pack.encode(new Map([[1, 'one'], ['two', 2]])),
      pack.encode(new Map([['a', 1], ['b', 2]])),
      // { b: 1, 10: 2, a: 3 }, whose own key order differs from the wire order
      Buffer.concat([Buffer.from([0x83]), str('b'), Buffer.from([1]), str('10'), Buffer.from([2]), str('a'), Buffer.from([3])]),
      // { __proto__: { x: 1 }, a: 2 }
      Buffer.concat([Buffer.from([0x82]), str('__proto__'), Buffer.from([0x81]), str('x'), Buffer.from([1]), str('a'), Buffer.from([2])]),
      // { a: 1, __proto__: 2, 7: 3 } with an integer key, so a Map
      Buffer.concat([Buffer.from([0x83]), str('a'), Buffer.from([1]), str('__proto__'), Buffer.from([2, 7, 3])]),
      // Maps next to plain objects, which the mapExtension variant tells apart
      pack.encode({ m: new Map([['a', 1], ['__proto__', new Map()], ['0', { o: new Map([[1, [new Map([['z', null]])]]]) }]]), o: { b: 2 } }),
      pack.encode(new Map(new Array(20).fill(0).map((_, i) => ['key' + i, new Map([[i, 'x'.repeat(i * 20)]])]))),
      // Map extensions (type 0x4d), well formed and not: an empty Map, a map 16
      // and a map 32 header, a payload that is not a map, an empty payload,
      // trailing bytes, entries and strings that run past the payload, a
      // truncated map 16 header, and a nested extension larger than its parent
      Buffer.from([0xd4, 0x4d, 0x80]),
      Buffer.from([0xc7, 5, 0x4d, 0xde, 0, 1, 1, 2]),
      Buffer.from([0xc7, 7, 0x4d, 0xdf, 0, 0, 0, 1, 1, 2]),
      Buffer.from([0xd4, 0x4d, 0x01]),
      Buffer.from([0xc7, 0, 0x4d]),
      Buffer.from([0xd5, 0x4d, 0x80, 0x01]),
      Buffer.from([0x92, 0xd4, 0x4d, 0x81, 0x01, 0x02]),
      Buffer.from([0x92, 0xd6, 0x4d, 0x81, 0x01, 0xa5, 0x61, 0x62, 0x63, 0x64]),
      Buffer.from([0x92, 0xd5, 0x4d, 0xde, 0x00, 0x01, 0x01]),
      Buffer.from([0x92, 0xd6, 0x4d, 0x81, 0x01, 0xd5, 0x4d, 0x80, 0x01, 0x01]),
      Buffer.from([0x92, 0xd6, 0x4d, 0x81, 0x01, 0x91, 0x91, 0x01, 0x01])
    ]
  } finally {
    console.warn = noop
  }
}

function outcome (fn) {
  try {
    return { value: fn() }
  } catch (err) {
    return { error: err.message }
  }
}

const variants = [
  {},
  { preferMap: true },
  { protoAction: 'remove' },
  { protoAction: 'ignore' },
  { mapExtension: 0x4d },
  { mapExtension: 0x4d, preferMap: true, maxMapLength: 19 }
]

variants.forEach(function (options) {
  const name = JSON.stringify(options)

  test('decoding below the recursion depth gives the same result ' + name, function (t) {
    const pack = msgpack(Object.assign({ maxDepth: DEPTH + 100 }, options))

    payloads(pack).forEach(function (payload, i) {
      const shallow = outcome(() => pack.decode(payload))
      const deep = outcome(() => pack.decode(wrap(payload, DEPTH)))
      if (deep.value !== undefined) deep.value = unwrap(deep.value, DEPTH)
      t.assert.deepStrictEqual(deep, shallow, 'payload ' + i)
    })
  })

  test('decoding a Buffer and a DynamicBuffer gives the same result ' + name, function (t) {
    const pack = msgpack(options)

    payloads(pack).forEach(function (payload, i) {
      const plain = outcome(() => pack.decode(payload))
      const dynamic = outcome(() => pack.decode(new DynamicBuffer(payload)))
      t.assert.deepStrictEqual(dynamic, plain, 'payload ' + i)
    })
  })
})

test('the key order of a map is kept below the recursion depth', function (t) {
  const pack = msgpack({ maxDepth: DEPTH + 100 })
  const noop = console.warn
  console.warn = function () {}
  const payload = pack.encode(new Map([['b', 1], ['10', 2], ['a', 3], [5, 4]]))
  console.warn = noop

  const map = unwrap(pack.decode(wrap(payload, DEPTH)), DEPTH)
  t.assert.deepStrictEqual([...map.keys()], ['b', '10', 'a', 5])
})

test('the depth limit applies below the recursion depth', function (t) {
  const pack = msgpack({ maxDepth: DEPTH })
  const nil = Buffer.from([0xc0])
  const map = Buffer.concat([Buffer.from([0x81]), str('a'), nil])

  t.assert.strictEqual(unwrap(pack.decode(wrap(nil, DEPTH)), DEPTH), null, 'arrays at the limit')
  t.assert.deepStrictEqual(unwrap(pack.decode(wrap(map, DEPTH - 1)), DEPTH - 1), { a: null }, 'a map at the limit')
  t.assert.throws(function () {
    pack.decode(wrap(nil, DEPTH + 1))
  }, /Maximum decode depth exceeded/, 'arrays over the limit')
  t.assert.throws(function () {
    pack.decode(wrap(map, DEPTH))
  }, /Maximum decode depth exceeded/, 'a map over the limit')
})

test('a truncated buffer is incomplete below the recursion depth', function (t) {
  const pack = msgpack({ maxDepth: DEPTH + 100 })
  const payload = pack.encode({ hello: 'world', list: [1, 2, 3] })
  const buf = wrap(payload, DEPTH)

  for (let length = 0; length < buf.length; length += length < DEPTH ? 50 : 1) {
    t.assert.throws(function () {
      pack.decode(buf.subarray(0, length))
    }, pack.IncompleteBufferError, 'length ' + length)
  }
})

test('extension decoders can decode while a decode is in progress', function (t) {
  const inner = msgpack({ preferMap: true })
  const outer = msgpack()

  function Envelope (value) {
    this.value = value
  }

  outer.register(0x42, Envelope, function (envelope) {
    return inner.encode(envelope.value)
  }, function (buf) {
    let failed
    try {
      inner.decode(buf.subarray(0, buf.length - 1))
    } catch (err) {
      failed = err
    }
    if (!(failed instanceof inner.IncompleteBufferError)) throw new Error('expected an incomplete buffer')
    return new Envelope(inner.decode(buf))
  })

  const value = { before: 'a', envelope: new Envelope({ x: [1, 2, 3] }), after: { b: 'c' } }
  const decoded = outer.decode(outer.encode([value, value]))

  t.assert.strictEqual(decoded.length, 2)
  decoded.forEach(function (entry) {
    t.assert.strictEqual(entry.before, 'a')
    t.assert.ok(entry.envelope.value instanceof Map, 'the inner instance keeps its own options')
    t.assert.deepStrictEqual(entry.envelope.value.get('x'), [1, 2, 3])
    t.assert.deepStrictEqual(entry.after, { b: 'c' }, 'the outer decode carries on where it was')
  })
})

test('Maps nested past the recursion depth round-trip with mapExtension', function (t) {
  const pack = msgpack({ mapExtension: 0x4d, maxDepth: DEPTH })
  let value = new Map([['leaf', { plain: true }]])
  for (let i = 0; i < DEPTH - 2; i++) value = i % 3 === 0 ? [value] : new Map([['k' + i, value], [i, 'sibling']])
  const encoded = pack.encode(value)

  t.assert.deepStrictEqual(pack.decode(encoded), value)
  t.assert.deepStrictEqual(pack.decode(new DynamicBuffer(encoded)), value)
  t.assert.throws(function () {
    msgpack({ mapExtension: 0x4d, maxDepth: DEPTH - 2 }).decode(encoded)
  }, /Maximum decode depth exceeded/)

  // Every byte of the outer Map extension is there, so cutting the buffer
  // anywhere past its header is incomplete, and never anything else.
  for (let length = 1; length < encoded.length; length += 7) {
    t.assert.throws(function () {
      pack.decode(encoded.subarray(0, length))
    }, pack.IncompleteBufferError, 'length ' + length)
  }
})
