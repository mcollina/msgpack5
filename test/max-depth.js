'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

function nestedArray (depth) {
  return Buffer.concat([Buffer.alloc(depth, 0x91), Buffer.from([0xc0])])
}

function nestedMap (depth) {
  const prefix = Buffer.alloc(depth * 3)

  for (let i = 0; i < depth; i++) {
    prefix[i * 3] = 0x81
    prefix[i * 3 + 1] = 0xa1
    prefix[i * 3 + 2] = 0x78
  }

  return Buffer.concat([prefix, Buffer.from([0xc0])])
}

function nestedValue (depth, wrap) {
  let value = null
  for (let i = 0; i < depth; i++) value = wrap(value, i)
  return value
}

function wrapArray (value) {
  return [value]
}

function wrapObject (value) {
  return { x: value }
}

function wrapMap (value) {
  return new Map([[1, value]])
}

test('limits array and map nesting depth by default', function (t) {
  const pack = msgpack()
  let array = pack.decode(nestedArray(100))
  let map = pack.decode(nestedMap(100))

  for (let i = 0; i < 100; i++) {
    array = array[0]
    map = map.x
  }

  t.assert.strictEqual(array, null, 'decodes arrays at the limit')
  t.assert.strictEqual(map, null, 'decodes maps at the limit')
  t.assert.throws(function () {
    pack.decode(nestedArray(101))
  }, /Maximum decode depth exceeded/, 'rejects arrays over the limit')
  t.assert.throws(function () {
    pack.decode(nestedMap(101))
  }, /Maximum decode depth exceeded/, 'rejects maps over the limit')
})

test('supports a custom maximum nesting depth', function (t) {
  const pack = msgpack({ maxDepth: 2 })

  t.assert.doesNotThrow(function () {
    pack.decode(nestedArray(2))
  }, 'decodes input at the configured limit')
  t.assert.throws(function () {
    pack.decode(nestedArray(3))
  }, /Maximum decode depth exceeded/, 'rejects input over the configured limit')
})

test('defaults maxDepth when other options are provided', function (t) {
  const pack = msgpack({ forceFloat64: true })

  t.assert.throws(function () {
    pack.decode(nestedArray(101))
  }, /Maximum decode depth exceeded/)
})

test('defaults maxDepth when it is explicitly undefined', function (t) {
  const pack = msgpack({ maxDepth: undefined })

  t.assert.doesNotThrow(function () {
    pack.decode(pack.encode(nestedValue(100, wrapArray)))
  }, 'encodes and decodes values at the default limit')
  t.assert.throws(function () {
    pack.encode(nestedValue(101, wrapArray))
  }, /Maximum encode depth exceeded/)
  t.assert.throws(function () {
    pack.decode(nestedArray(101))
  }, /Maximum decode depth exceeded/)
})

test('allows scalars but no containers when maxDepth is zero', function (t) {
  const pack = msgpack({ maxDepth: 0 })

  t.assert.strictEqual(pack.decode(Buffer.from([0xc0])), null, 'decodes a scalar')
  t.assert.throws(function () {
    pack.decode(Buffer.from([0x90]))
  }, /Maximum decode depth exceeded/, 'rejects an empty container')
})

test('validates maxDepth', function (t) {
  const invalid = [-1, 1.5, Infinity, NaN, '100', null]

  invalid.forEach(function (maxDepth) {
    t.assert.throws(function () {
      msgpack({ maxDepth })
    }, /maxDepth must be a non-negative integer/)
  })
})

test('reports a controlled error from the decoder stream', async function (t) {
  t.plan(2)

  const decoder = msgpack().decoder()
  const done = new Promise((resolve, reject) => {
    decoder.on('error', function (err) {
      t.assert.strictEqual(err.message, 'Maximum decode depth exceeded')
      t.assert.ok(!(err instanceof RangeError), 'does not exhaust the native stack')
      resolve()
    })
  })
  decoder.end(nestedArray(101))
  await done
})

test('limits nesting depth when encoding by default', function (t) {
  const pack = msgpack()

  ;[wrapArray, wrapObject, wrapMap].forEach(function (wrap) {
    const atLimit = nestedValue(100, wrap)
    t.assert.deepStrictEqual(pack.decode(pack.encode(atLimit)), atLimit, wrap.name + ' at the limit')
    t.assert.throws(function () {
      pack.encode(nestedValue(101, wrap))
    }, /Maximum encode depth exceeded/, wrap.name + ' over the limit')
  })
})

test('applies a custom maxDepth to encoding', function (t) {
  const pack = msgpack({ maxDepth: 2 })

  t.assert.doesNotThrow(function () {
    pack.encode([{ a: 1 }, new Map([[1, 2]]), []])
  }, 'encodes values at the configured limit')
  t.assert.throws(function () {
    pack.encode([{ a: [] }])
  }, /Maximum encode depth exceeded/, 'rejects values over the configured limit')
})

test('encodes scalars but no collections when maxDepth is zero', function (t) {
  const pack = msgpack({ maxDepth: 0 })

  t.assert.deepStrictEqual(pack.encode(null), Buffer.from([0xc0]), 'encodes a scalar')
  t.assert.deepStrictEqual(pack.encode('a'), Buffer.from([0xa1, 0x61]), 'encodes a string')
  t.assert.deepStrictEqual(pack.encode(Buffer.from([1])), Buffer.from([0xc4, 0x01, 0x01]), 'encodes binary data')
  t.assert.strictEqual(pack.encode(new Date(0)).length, 6, 'encodes a timestamp')
  ;[[], {}, new Map()].forEach(function (value) {
    t.assert.throws(function () {
      pack.encode(value)
    }, /Maximum encode depth exceeded/, 'rejects ' + Object.prototype.toString.call(value))
  })
})

test('extension values are not collections when encoding', function (t) {
  function Point (x, y) {
    this.x = x
    this.y = y
  }

  const pack = msgpack({ maxDepth: 1 })
  pack.register(0x10, Point, function (point) {
    return Buffer.from([point.x, point.y])
  }, function (buf) {
    return new Point(buf[0], buf[1])
  })

  const value = [new Date(0), new Point(1, 2), Buffer.from('a'), new Uint8Array([1])]
  t.assert.strictEqual(pack.decode(pack.encode(value)).length, 4)
})

test('the encoder refuses exactly what the decoder refuses', function (t) {
  // Maps with string keys warn when there is no mapExtension.
  t.mock.method(console, 'warn', function () {})

  const values = [
    nestedValue(5, wrapArray),
    nestedValue(5, wrapObject),
    nestedValue(5, wrapMap),
    nestedValue(5, (value, i) => i % 2 ? [value] : { x: value }),
    nestedValue(5, (value, i) => i % 2 ? new Map([['k', value]]) : [value, {}]),
    new Map([[[[]], 'an array key counts as nested in its map']]),
    new Map([[new Map([[[], 1]]), 'so does a Map key']]),
    { a: [new Date(0)], b: { c: Buffer.from('x') } }
  ]

  ;[{}, { mapExtension: 0x4d }].forEach(function (options) {
    values.forEach(function (value, i) {
      const encoded = msgpack(Object.assign({ maxDepth: 1000 }, options)).encode(value)
      for (let maxDepth = 0; maxDepth <= 6; maxDepth++) {
        const pack = msgpack(Object.assign({ maxDepth }, options))
        let encodeError = null
        let decodeError = null
        try { pack.encode(value) } catch (err) { encodeError = err.message }
        try { pack.decode(encoded) } catch (err) { decodeError = err.message }
        t.assert.strictEqual(encodeError && encodeError.replace('encode', 'decode'), decodeError,
          'value ' + i + ' with maxDepth ' + maxDepth + ' and ' + JSON.stringify(options))
      }
    })
  })
})

test('reports a controlled error for deeply nested and cyclic values', function (t) {
  const pack = msgpack()
  // A value as deep as this exhausts the JavaScript stack of a recursive
  // encoder.
  const deep = JSON.parse('['.repeat(100000) + 'null' + ']'.repeat(100000))
  const cyclic = { a: [] }
  cyclic.a.push(cyclic)

  ;[deep, cyclic].forEach(function (value) {
    t.assert.throws(function () {
      pack.encode(value)
    }, function (err) {
      return err.message === 'Maximum encode depth exceeded' && !(err instanceof RangeError)
    })
  })

  t.assert.deepStrictEqual(pack.encode([{ a: 1 }]), Buffer.from([0x91, 0x81, 0xa1, 0x61, 0x01]), 'encodes normally afterwards')
})

test('reports a controlled error from the encoder stream', async function (t) {
  t.plan(2)

  const encoder = msgpack().encoder()
  const done = new Promise((resolve) => {
    encoder.on('error', function (err) {
      t.assert.strictEqual(err.message, 'Maximum encode depth exceeded')
      t.assert.ok(!(err instanceof RangeError), 'does not exhaust the native stack')
      resolve()
    })
  })
  encoder.end(nestedValue(101, wrapArray))
  await done
})
