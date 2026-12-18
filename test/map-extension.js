'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const msgpack = require('../')

const TYPE = 0x4d

function captureWarnings (t) {
  const warnings = []
  t.mock.method(console, 'warn', function (message) { warnings.push(message) })
  return warnings
}

// A Map of up to 128 one-byte keys and values: its payload is the map header
// plus two bytes per entry.
function mapOf (entries) {
  const map = new Map()
  for (let i = 0; i < entries; i++) map.set(i, i)
  return map
}

test('plain objects and Maps both round-trip with mapExtension', function (t) {
  const warnings = captureWarnings(t)
  const pack = msgpack({ mapExtension: TYPE })
  const value = {
    m: new Map([['a', 1]]),
    o: { b: 2 },
    empty: new Map(),
    emptyObject: {},
    mixed: new Map([['a', 1], [2, 3], [null, [new Map([['x', { y: new Map([['z', null]]) }]])]]]),
    list: [new Map([['k', 'v']]), { k: 'v' }]
  }

  const decoded = pack.decode(pack.encode(value))
  t.assert.deepStrictEqual(decoded, value)
  t.assert.ok(decoded.m instanceof Map)
  t.assert.ok(!(decoded.o instanceof Map))
  t.assert.ok(decoded.empty instanceof Map)
  t.assert.ok(decoded.list[0] instanceof Map)
  t.assert.ok(!(decoded.list[1] instanceof Map))
  t.assert.ok(decoded.mixed.get(null)[0].get('x').y instanceof Map)
  t.assert.deepStrictEqual(warnings, [])
})

test('a Map is an ext holding a regular map', function (t) {
  const pack = msgpack({ mapExtension: TYPE })

  // payloads of 1, 2, 4, 8 and 16 bytes use the fixext headers
  t.assert.deepStrictEqual(pack.encode(new Map()), Buffer.from([0xd4, TYPE, 0x80]))
  t.assert.deepStrictEqual(pack.encode(new Map([['a', 1]])), Buffer.from([0xd6, TYPE, 0x81, 0xa1, 0x61, 0x01]))
  t.assert.deepStrictEqual(pack.encode(new Map([[1, 2]])), Buffer.from([0xc7, 3, TYPE, 0x81, 0x01, 0x02]))
  t.assert.deepStrictEqual(
    pack.encode(new Map([['a', 1], ['cd', 2]])),
    Buffer.from([0xd7, TYPE, 0x82, 0xa1, 0x61, 0x01, 0xa2, 0x63, 0x64, 0x02])
  )

  // plain objects are untouched
  t.assert.deepStrictEqual(pack.encode({ a: 1 }), Buffer.from([0x81, 0xa1, 0x61, 0x01]))

  // a Map nested in a Map
  t.assert.deepStrictEqual(
    pack.encode(new Map([[1, new Map()]])),
    Buffer.from([0xc7, 5, TYPE, 0x81, 0x01, 0xd4, TYPE, 0x80])
  )
})

test('the ext header matches the payload size on both sides of each boundary', function (t) {
  const pack = msgpack({ mapExtension: TYPE })

  // Maps of one-byte keys and values: [entries, payload bytes, header]
  const cases = [
    [7, 15, [0xc7, 15, TYPE]],
    [15, 31, [0xc7, 31, TYPE]],
    [16, 35, [0xc7, 35, TYPE]], // the payload starts with a map 16 header
    [126, 255, [0xc7, 255, TYPE]],
    [127, 257, [0xc8, 0x01, 0x01, TYPE]]
  ]

  for (const [entries, payload, header] of cases) {
    const map = mapOf(entries)
    const encoded = pack.encode(map)
    t.assert.strictEqual(encoded.length, header.length + payload, entries + ' entries')
    t.assert.deepStrictEqual(encoded.subarray(0, header.length), Buffer.from(header), entries + ' entries')
    t.assert.deepStrictEqual(pack.decode(encoded), map, entries + ' entries')
  }

  // Larger payloads: a single entry whose value is a string of the right size.
  for (const [payload, header] of [
    [255, [0xc7, 255, TYPE]],
    [256, [0xc8, 0x01, 0x00, TYPE]],
    [65535, [0xc8, 0xff, 0xff, TYPE]],
    [65536, [0xc9, 0x00, 0x01, 0x00, 0x00, TYPE]],
    [100000, [0xc9, 0x00, 0x01, 0x86, 0xa0, TYPE]]
  ]) {
    // map header (1) + key (1) + str header (2, 3 or 5) + bytes
    const strHeader = payload - 2 <= 0xff + 2 ? 2 : payload - 2 <= 0xffff + 3 ? 3 : 5
    const map = new Map([[0, 'x'.repeat(payload - 2 - strHeader)]])
    const encoded = pack.encode(map)
    t.assert.strictEqual(encoded.length, header.length + payload, payload + ' bytes')
    t.assert.deepStrictEqual(encoded.subarray(0, header.length), Buffer.from(header), payload + ' bytes')
    t.assert.deepStrictEqual(pack.decode(encoded), map, payload + ' bytes')
    // and inside a larger message, after the header has been moved down
    t.assert.deepStrictEqual(pack.decode(pack.encode([1, map, 'tail', map])), [1, map, 'tail', map], payload + ' bytes')
  }

  // 16-byte payload: fixext 16
  const sixteen = new Map([[0, 'x'.repeat(13)]])
  t.assert.deepStrictEqual(pack.encode(sixteen).subarray(0, 2), Buffer.from([0xd8, TYPE]))
  t.assert.deepStrictEqual(pack.decode(pack.encode(sixteen)), sixteen)
})

test('large Maps round-trip with mapExtension', function (t) {
  const pack = msgpack({ mapExtension: TYPE })
  for (const entries of [15, 16, 17, 65535, 65536, 70000]) {
    const map = new Map()
    for (let i = 0; i < entries; i++) map.set('key' + i, i)
    const decoded = pack.decode(pack.encode({ map }))
    t.assert.ok(decoded.map instanceof Map)
    t.assert.strictEqual(decoded.map.size, entries)
    t.assert.deepStrictEqual([...decoded.map.keys()].slice(-2), ['key' + (entries - 2), 'key' + (entries - 1)])
  }
  t.assert.deepStrictEqual(pack.decode(pack.encode(mapOf(100))), mapOf(100))
})

test('Maps keep the wire order of keys that a plain object would reorder', function (t) {
  const pack = msgpack({ mapExtension: TYPE })
  const map = new Map([['b', 1], ['1', 2], ['__proto__', 3], ['a', 4], ['0', 5]])
  const decoded = pack.decode(pack.encode(map))
  t.assert.deepStrictEqual([...decoded.entries()], [...map.entries()])
})

test('mapExtension decodes from a DynamicBuffer and through streams', async function (t) {
  const pack = msgpack({ mapExtension: TYPE })
  const value = { m: new Map([['a', new Map([['b', { c: 1 }]])]]), o: { d: 2 } }
  const encoded = pack.encode(value)

  t.assert.deepStrictEqual(pack.decode(new DynamicBuffer([encoded.subarray(0, 5), encoded.subarray(5)])), value)

  // one byte at a time, so the incremental decoder sees every split
  const decoder = pack.decoder()
  const results = []
  decoder.on('data', function (data) { results.push(data) })
  const finished = new Promise(function (resolve, reject) {
    decoder.on('end', resolve)
    decoder.on('error', reject)
  })
  const twice = Buffer.concat([encoded, encoded])
  for (let i = 0; i < twice.length; i++) decoder.write(twice.subarray(i, i + 1))
  decoder.end()
  await finished
  t.assert.deepStrictEqual(results, [value, value])

  const encoder = pack.encoder()
  const chunks = []
  encoder.on('data', function (chunk) { chunks.push(chunk) })
  encoder.end(value)
  await new Promise(function (resolve) { encoder.on('end', resolve) })
  t.assert.deepStrictEqual(Buffer.concat(chunks), encoded)
})

test('an incomplete Map extension is incomplete, not an error', function (t) {
  const pack = msgpack({ mapExtension: TYPE })
  const encoded = pack.encode(new Map([['a', 'hello world'], ['b', [1, 2, 3]]]))
  for (let i = 1; i < encoded.length; i++) {
    t.assert.throws(function () { pack.decode(encoded.subarray(0, i)) }, pack.IncompleteBufferError, 'cut at ' + i)
  }
})

test('malformed Map extension payloads are rejected', function (t) {
  const pack = msgpack({ mapExtension: TYPE })

  // not a map
  t.assert.throws(function () { pack.decode(Buffer.from([0xd4, TYPE, 0x01])) }, /must be a map/)
  t.assert.throws(function () { pack.decode(Buffer.from([0xd4, TYPE, 0x90])) }, /must be a map/)
  // empty payload
  t.assert.throws(function () { pack.decode(Buffer.from([0xc7, 0, TYPE])) }, /must be a map/)
  // trailing bytes after the map
  t.assert.throws(function () { pack.decode(Buffer.from([0xd5, TYPE, 0x80, 0x01])) }, /exactly one map/)
  // a map that claims more entries than the payload holds must not read the
  // bytes that follow the extension
  t.assert.throws(function () { pack.decode(Buffer.from([0xd4, TYPE, 0x81, 0x01, 0x02])) }, /exactly one map/)
  t.assert.throws(function () { pack.decode(Buffer.from([0x92, 0xd5, TYPE, 0x81, 0x01, 0x02, 0x03])) }, /exactly one map/)
  // a string in the payload that runs past its end
  t.assert.throws(function () { pack.decode(Buffer.from([0xd6, TYPE, 0x81, 0x01, 0xa5, 0x61, 0x62, 0x63, 0x64])) }, /exactly one map/)
})

test('maxDepth and maxMapLength apply to Map extensions', function (t) {
  const encoder = msgpack({ mapExtension: TYPE })
  let nested = new Map([['leaf', 1]])
  for (let i = 0; i < 9; i++) nested = new Map([['k', nested]])
  const encoded = encoder.encode(nested) // 10 levels

  t.assert.deepStrictEqual(msgpack({ mapExtension: TYPE, maxDepth: 10 }).decode(encoded), nested)
  t.assert.throws(function () { msgpack({ mapExtension: TYPE, maxDepth: 9 }).decode(encoded) }, /Maximum decode depth exceeded/)

  // mixed with arrays and plain objects
  const mixed = encoder.encode([{ a: new Map([['b', [new Map()]]]) }]) // 5 levels
  t.assert.doesNotThrow(function () { msgpack({ mapExtension: TYPE, maxDepth: 5 }).decode(mixed) })
  t.assert.throws(function () { msgpack({ mapExtension: TYPE, maxDepth: 4 }).decode(mixed) }, /Maximum decode depth exceeded/)

  const limited = msgpack({ mapExtension: TYPE, maxMapLength: 2 })
  t.assert.doesNotThrow(function () { limited.decode(encoder.encode(mapOf(2))) })
  t.assert.throws(function () { limited.decode(encoder.encode(mapOf(3))) }, RangeError)
})

test('__proto__ is an ordinary key of a Map extension', function (t) {
  const pack = msgpack({ mapExtension: TYPE })
  const decoded = pack.decode(pack.encode(new Map([['__proto__', { polluted: true }]])))
  t.assert.ok(decoded instanceof Map)
  t.assert.deepStrictEqual(decoded.get('__proto__'), { polluted: true })
  t.assert.strictEqual({}.polluted, undefined)

  // but still guarded in a plain object inside a Map
  const evil = Buffer.from([0xc7, 14, TYPE, 0x81, 0x01, 0x81, 0xa9, 0x5f, 0x5f, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x5f, 0x5f, 0x01])
  t.assert.throws(function () { pack.decode(evil) }, /forbidden prototype property/)
})

test('mapExtension works together with preferMap and custom types', function (t) {
  const pack = msgpack({ mapExtension: TYPE, preferMap: true })
  const decoded = pack.decode(pack.encode({ m: new Map([['a', 1]]), o: { b: 2 } }))
  // preferMap still turns native maps into Maps
  t.assert.deepStrictEqual(decoded, new Map([['m', new Map([['a', 1]])], ['o', new Map([['b', 2]])]]))

  function Point (x, y) { this.x = x; this.y = y }
  const custom = msgpack({ mapExtension: TYPE })
  custom.register(0x42, Point, function (p) { return custom.encode([p.x, p.y]) }, function (buf) {
    const [x, y] = custom.decode(buf)
    return new Point(x, y)
  })
  const value = new Map([['p', new Point(1, 2)], ['d', new Date(1000)]])
  t.assert.deepStrictEqual(custom.decode(custom.encode([value, { q: new Point(3, 4) }])), [value, { q: new Point(3, 4) }])
})

test('the Map extension type cannot be registered again', function (t) {
  const pack = msgpack({ mapExtension: TYPE })
  t.assert.throws(function () { pack.register(TYPE, Set, function () {}, function () {}) }, /mapExtension/)
  t.assert.throws(function () { pack.registerDecoder(TYPE, function () {}) }, /mapExtension/)
  t.assert.doesNotThrow(function () { pack.registerDecoder(TYPE + 1, function () {}) })
})

test('mapExtension must be an extension type between 0 and 127', function (t) {
  for (const bad of [-1, 128, 1.5, NaN, '77', true, null]) {
    t.assert.throws(function () { msgpack({ mapExtension: bad }) }, TypeError, String(bad))
  }
  for (const good of [0, 1, 127]) {
    const pack = msgpack({ mapExtension: good })
    t.assert.deepStrictEqual(pack.decode(pack.encode(new Map([['a', 1]]))), new Map([['a', 1]]))
  }
})

test('without mapExtension the type is unknown and the wire format is unchanged', function (t) {
  captureWarnings(t)
  const pack = msgpack()
  t.assert.deepStrictEqual(pack.encode(new Map([['a', 1]])), Buffer.from([0x81, 0xa1, 0x61, 0x01]))
  t.assert.deepStrictEqual(pack.encode(new Map([[1, 2]])), Buffer.from([0x81, 0x01, 0x02]))
  t.assert.throws(function () { pack.decode(Buffer.from([0xd4, TYPE, 0x80])) }, /unable to find ext type/)
})

test('a Map with string only keys warns once per instance', function (t) {
  const warnings = captureWarnings(t)
  const pack = msgpack()

  pack.encode(new Map([[1, 2]]))
  t.assert.strictEqual(warnings.length, 0)

  pack.encode(new Map([['a', 1]]))
  pack.encode(new Map([['b', 2]]))
  pack.encode({ nested: [new Map([['c', 3]]), new Map()] })
  t.assert.strictEqual(warnings.length, 1)
  t.assert.match(warnings[0], /Map with string only keys will be deserialized as an object!/)

  // each instance reports for itself
  msgpack().encode(new Map([['a', 1]]))
  t.assert.strictEqual(warnings.length, 2)

  // and neither preferMap nor mapExtension warn at all
  msgpack({ preferMap: true }).encode(new Map([['a', 1]]))
  msgpack({ mapExtension: TYPE }).encode(new Map([['a', 1]]))
  t.assert.strictEqual(warnings.length, 2)
})

test('negative and positive extension types are still told apart from the Map type', function (t) {
  // 0xcd as a signed byte is -51: it must not be taken for type 0x4d, nor the
  // other way round, in fixext and in ext 8/16/32 headers alike.
  const pack = msgpack({ mapExtension: TYPE })
  function Custom (payload) { this.payload = payload }
  pack.register(0x7f, Custom, function (c) { return c.payload }, function (buf) { return new Custom(Buffer.from(buf)) })

  for (const size of [1, 2, 3, 4, 8, 16, 17, 255, 256, 65535, 65536]) {
    const value = [new Custom(Buffer.alloc(size, 0x80)), new Map([['k', new Date(1000)]]), new Date(-1)]
    t.assert.deepStrictEqual(pack.decode(pack.encode(value)), value, 'payload of ' + size)
  }

  for (const header of [[0xd4, 0xcd, 0x80], [0xc7, 1, 0xcd, 0x80], [0xc8, 0, 1, 0xcd, 0x80], [0xc9, 0, 0, 0, 1, 0xcd, 0x80]]) {
    t.assert.throws(function () { pack.decode(Buffer.from(header)) }, /unable to find ext type -51/)
  }
  for (const header of [[0xd4, TYPE, 0x80], [0xc7, 1, TYPE, 0x80], [0xc8, 0, 1, TYPE, 0x80], [0xc9, 0, 0, 0, 1, TYPE, 0x80]]) {
    t.assert.deepStrictEqual(pack.decode(Buffer.from(header)), new Map())
  }
})

test('an extension decoder inside a Map can decode on its own terms', function (t) {
  const inner = msgpack()
  const outer = msgpack({ mapExtension: TYPE })
  function Envelope (value) { this.value = value }

  outer.register(0x42, Envelope, function (envelope) {
    return inner.encode(envelope.value)
  }, function (buf) {
    // Inside the Map extension of the outer decode, a truncated buffer is
    // still just incomplete for this unrelated decode.
    let failed
    try {
      inner.decode(buf.subarray(0, buf.length - 1))
    } catch (err) {
      failed = err
    }
    if (!(failed instanceof inner.IncompleteBufferError)) throw new Error('expected an incomplete buffer, got ' + failed)
    return new Envelope(inner.decode(buf))
  })

  const value = new Map([['before', 1], ['envelope', new Envelope({ x: [1, 2, 3] })], ['after', new Map([['b', 'c']])]])
  t.assert.deepStrictEqual(outer.decode(outer.encode([value, value])), [value, value])
  // and the outer decode still rejects what follows a malformed Map
  t.assert.throws(function () { outer.decode(Buffer.from([0xd4, TYPE, 0x81, 0x01, 0x02])) }, /exactly one map/)
})
