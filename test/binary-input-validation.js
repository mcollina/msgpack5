'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const { once } = require('node:events')
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const msgpack = require('../')
const toBuffer = require('../lib/helpers.js').toBuffer
const byteViewLength = require('../lib/binary.js').byteViewLength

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

test('binary lengths come from byte view internal slots', function (t) {
  for (const compatibilityMode of [false, true]) {
    const pack = msgpack({ compatibilityMode })
    const expected = compatibilityMode ? 'a3010203' : 'c403010203'

    for (const makeValue of [
      function () { return Buffer.from([1, 2, 3]) },
      function () { return new Uint8Array([1, 2, 3]) }
    ]) {
      for (const length of [-100, 1.5, 1024, 0x100000000]) {
        const value = makeValue()
        Object.defineProperty(value, 'length', { value: length })
        Object.defineProperty(value, 'byteLength', { value: length })
        t.assert.strictEqual(pack.encode(value).toString('hex'), expected)
      }
    }
  }
})

test('view coercion ignores shadowed buffer metadata', function (t) {
  const backing = new Uint8Array([9, 1, 2, 3, 9])

  for (const value of [backing.subarray(1, 4), new DataView(backing.buffer, 1, 3)]) {
    Object.defineProperty(value, 'buffer', { value: new ArrayBuffer(16) })
    Object.defineProperty(value, 'byteOffset', { value: 0 })
    Object.defineProperty(value, 'byteLength', { value: 16 })
    t.assert.strictEqual(toBuffer(value).toString('hex'), '010203')
  }
})

test('byte view lengths come from internal slots for typed arrays and DataViews', function (t) {
  const backing = new Uint8Array([9, 1, 2, 3, 9])

  for (const value of [backing.subarray(1, 4), new DataView(backing.buffer, 1, 3)]) {
    Object.defineProperty(value, 'byteLength', { value: 16 })
    t.assert.strictEqual(byteViewLength(value), 3)
  }
})

test('decoding uses byte view internal metadata', function (t) {
  const pack = msgpack()

  for (const encoded of [pack.encode({ hello: 'world' }), new Uint8Array(pack.encode({ hello: 'world' }))]) {
    Object.defineProperty(encoded, 'buffer', { value: new ArrayBuffer(1) })
    Object.defineProperty(encoded, 'byteOffset', { value: 0 })
    Object.defineProperty(encoded, 'byteLength', { value: 1 })
    Object.defineProperty(encoded, 'length', { value: 1 })
    t.assert.deepStrictEqual(pack.decode(encoded), { hello: 'world' })
  }
})

test('DynamicBuffer length comes from its chunks', function (t) {
  const pack = msgpack()
  const encoded = pack.encode({ hello: 'world' })
  Object.defineProperty(encoded, 'length', { value: 1 })
  const input = new DynamicBuffer([encoded])
  input.length = 1

  t.assert.deepStrictEqual(pack.decode(input), { hello: 'world' })
})

test('decoder streams ignore forged chunk metadata', async function (t) {
  const pack = msgpack()
  const expected = { hello: 'world' }

  for (const makeInput of [
    function () { return pack.encode(expected) },
    function () { return new Uint8Array(pack.encode(expected)) },
    function () {
      const chunk = pack.encode(expected)
      Object.defineProperty(chunk, 'length', { value: 1 })
      const input = new DynamicBuffer([chunk])
      input.length = 1
      return input
    }
  ]) {
    const input = makeInput()
    if (!DynamicBuffer.isDynamicBuffer(input)) {
      Object.defineProperty(input, 'buffer', { value: new ArrayBuffer(1) })
      Object.defineProperty(input, 'byteOffset', { value: 0 })
      Object.defineProperty(input, 'byteLength', { value: 1 })
      Object.defineProperty(input, 'length', { value: 1 })
    }

    const decoder = pack.decoder()
    const values = []
    decoder.on('data', function (value) { values.push(value) })
    const done = once(decoder, 'end')
    decoder.end(input)
    await done

    t.assert.deepStrictEqual(values, [expected])
  }
})

test('Map size and entries come from Map internal slots', function (t) {
  for (const options of [{ preferMap: true }, { mapExtension: 0x42 }]) {
    const pack = msgpack(options)
    const value = new Map([['key', 'value']])
    Object.defineProperty(value, 'size', { value: 1024 })
    Object.defineProperty(value, 'keys', { value: function * () {} })
    Object.defineProperty(value, 'entries', { value: function * () {} })
    Object.defineProperty(value, Symbol.iterator, { value: function * () {} })

    t.assert.deepStrictEqual(pack.decode(pack.encode(value)), new Map([['key', 'value']]))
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

test('objects spoofing the DynamicBuffer marker are not binary', function (t) {
  const pack = msgpack()
  const marker = Object.getOwnPropertySymbols(new DynamicBuffer())[0]
  const fake = { [marker]: true, length: 16, buffers: [] }
  const value = {}

  pack.registerEncoder(function (obj) { return obj === value }, function () { return fake })

  t.assert.throws(function () {
    pack.encode(value)
  }, /binary data must be a Buffer, Uint8Array, or DynamicBuffer/)
})

test('extension lengths come from binary internal state', function (t) {
  const bufferPack = msgpack()
  const bufferValue = {}
  const encodedBuffer = Buffer.from([0x42, 1])
  Object.defineProperty(encodedBuffer, 'length', { value: 1024 })
  bufferPack.registerEncoder(function (obj) { return obj === bufferValue }, function () { return encodedBuffer })
  t.assert.strictEqual(bufferPack.encode(bufferValue).toString('hex'), 'd44201')

  const dynamicPack = msgpack()
  const dynamicValue = {}
  const encodedDynamic = new DynamicBuffer([Buffer.from([0x43, 2])])
  encodedDynamic.length = 1024
  Object.defineProperty(encodedDynamic, 'buffers', { value: [] })
  dynamicPack.registerEncoder(function (obj) { return obj === dynamicValue }, function () { return encodedDynamic })
  t.assert.strictEqual(dynamicPack.encode(dynamicValue).toString('hex'), 'd44302')
})

test('decode with a state normalizes DynamicBuffer chunks', function (t) {
  const pack = msgpack()
  const value = { hello: 'world' }
  const encoded = pack.encode(value)

  // Valid data still decodes when the DynamicBuffer metadata is tampered with.
  const input = new DynamicBuffer([Buffer.from(encoded)])
  input.length = 1
  t.assert.deepStrictEqual(pack.decode(input, { stack: [] }), value)

  // A forged chunk length cannot make DynamicBuffer#slice() hand the decoder
  // uninitialized bytes.
  const header = Buffer.from([0xc4, 0x64, 0xaa, 0xbb]) // bin8 claims 100 bytes
  const chunk = Buffer.from([0xcc])
  Object.defineProperty(chunk, 'length', { value: 100 })
  const forged = new DynamicBuffer([header, chunk])
  t.assert.throws(function () {
    pack.decode(forged, { stack: [] })
  }, pack.IncompleteBufferError)
})
