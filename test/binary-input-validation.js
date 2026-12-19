'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

function forgedObject () {
  return JSON.parse('{"readUInt32LE":1,"length":16,"buffer":[]}')
}

function encodedMap (pack) {
  return Buffer.concat([
    Buffer.from([0x83]),
    pack.encode('readUInt32LE'), pack.encode(1),
    pack.encode('length'), pack.encode(16),
    pack.encode('buffer'), pack.encode([])
  ])
}

for (const compatibilityMode of [false, true]) {
  test('Buffer-like plain objects remain maps' + (compatibilityMode ? ' in compatibility mode' : ''), function (t) {
    const pack = msgpack({ compatibilityMode })
    const value = forgedObject()

    t.assert.deepStrictEqual(pack.decode(pack.encode(value)), value)
    t.assert.deepStrictEqual(pack.decode(pack.encode({ nested: value })), { nested: value })
  })
}

test('decoded maps cannot be mistaken for binary data', function (t) {
  const pack = msgpack()
  const value = pack.decode(encodedMap(pack))

  t.assert.deepStrictEqual(value, forgedObject())
  t.assert.deepStrictEqual(pack.decode(pack.encode(value)), value)
})

test('genuine byte views are encoded as binary data', function (t) {
  const pack = msgpack()

  for (const value of [Buffer.from([1, 2, 3]), new Uint8Array([1, 2, 3])]) {
    t.assert.strictEqual(pack.encode(value).toString('hex'), 'c403010203')
  }
})

test('extension encoders must return binary data', function (t) {
  const pack = msgpack()
  const value = {}

  pack.registerEncoder(function (obj) { return obj === value }, function () {
    return { length: 16, buffer: [] }
  })

  t.assert.throws(function () {
    pack.encode(value)
  }, /binary data must be a Buffer, Uint8Array, or DynamicBuffer/)
})
