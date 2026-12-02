'use strict'

const Buffer = require('safe-buffer').Buffer
const { once } = require('node:events')
const test = require('node:test')
const msgpack = require('../')

function fixstr (str) {
  const bytes = Buffer.from(str, 'utf8')
  return Buffer.concat([Buffer.from([0xa0 | bytes.length]), bytes])
}

// Short map keys are served from a cache indexed by a hash of their bytes.

test('decode many distinct keys, more than the key cache holds', function (t) {
  const pack = msgpack()
  const obj = {}
  for (let i = 0; i < 20000; i++) obj['key-' + i.toString(36)] = i

  const encoded = pack.encode(obj)
  t.assert.deepStrictEqual(pack.decode(encoded), obj)
  // again, now that every cache slot has been written at least once
  t.assert.deepStrictEqual(pack.decode(encoded), obj)
})

test('decode keys that share a prefix or differ by one byte', function (t) {
  const pack = msgpack()
  const keys = ['', 'a', 'aa', 'aaa', 'ab', 'b', 'a\u0000', 'a'.repeat(31), 'a'.repeat(30) + 'b', '\u00e9', '\u00e8', 'e\u0301', '\u20ac', '0', '00']

  for (let round = 0; round < 3; round++) {
    for (const key of keys) {
      const encoded = Buffer.concat([Buffer.from([0x81]), fixstr(key), Buffer.from([0x01])])
      t.assert.deepStrictEqual(Object.keys(pack.decode(encoded)), [key])
    }
  }
})

test('decode keys of 32 bytes and more', function (t) {
  const pack = msgpack()
  const obj = { ['k'.repeat(32)]: 1, ['k'.repeat(300)]: 2, ['k'.repeat(31)]: 3 }

  t.assert.deepStrictEqual(pack.decode(pack.encode(obj)), obj)
})

test('keys and values holding the same text decode to equal strings', function (t) {
  const pack = msgpack()
  const obj = { name: 'name', list: ['name', 'list', { list: 'name' }] }

  t.assert.deepStrictEqual(pack.decode(pack.encode(obj)), obj)
  t.assert.deepStrictEqual(pack.decode(pack.encode(obj)), obj)
})

test('keys are shared between instances without mixing up their options', function (t) {
  const plain = msgpack()
  const mapped = msgpack({ preferMap: true })
  const encoded = plain.encode({ a: 1, b: { a: 2 } })

  t.assert.deepStrictEqual(plain.decode(encoded), { a: 1, b: { a: 2 } })
  t.assert.deepStrictEqual(mapped.decode(encoded), new Map([['a', 1], ['b', new Map([['a', 2]])]]))
  t.assert.deepStrictEqual(plain.decode(encoded), { a: 1, b: { a: 2 } })
})

// A map with a non-string key decodes to a Map, which must list the keys in
// wire order even when a plain object would have listed them differently.

const mixed = [
  ['integer-like keys', [['b', 1], ['1', 2], ['a', 3], ['0', 4], [7, 5]]],
  ['a __proto__ key', [['b', 1], ['__proto__', 2], ['a', 3], [7, 4]]],
  ['a repeated __proto__ key', [['__proto__', 1], ['b', 2], ['__proto__', 3], [7, 4], ['c', 5]]],
  ['a repeated key', [['b', 1], ['2', 2], ['b', 3], [7, 4]]],
  ['a non-string key first', [[7, 1], ['1', 2], ['b', 3]]],
  ['ordinary keys', [['b', 1], ['a', 2], [null, 3], ['c', 4]]]
]

function encodeEntries (pack, entries) {
  const parts = [Buffer.from([0x80 | entries.length])]
  for (const [key, value] of entries) parts.push(pack.encode(key), pack.encode(value))
  return Buffer.concat(parts)
}

for (const [name, entries] of mixed) {
  test('a Map with ' + name + ' keeps the wire order', async function (t) {
    const pack = msgpack()
    const encoded = encodeEntries(pack, entries)
    const expected = [...new Map(entries)]

    const decoded = pack.decode(encoded)
    t.assert.ok(decoded instanceof Map)
    t.assert.deepStrictEqual([...decoded], expected)

    // nested, and through the streaming decoder, one byte at a time
    for (const chunkSize of [encoded.length + 1, 1]) {
      const decoder = pack.decoder()
      const values = []
      decoder.on('data', (value) => values.push(value))
      const done = once(decoder, 'end')
      const message = Buffer.concat([Buffer.from([0x91]), encoded])
      for (let i = 0; i < message.length; i += chunkSize) decoder.write(message.subarray(i, i + chunkSize))
      decoder.end()
      await done

      t.assert.strictEqual(values.length, 1)
      t.assert.deepStrictEqual([...values[0][0]], expected)
    }
  })
}

test('integer-like and __proto__ keys still decode to a plain object', function (t) {
  const pack = msgpack({ protoAction: 'remove' })
  const encoded = encodeEntries(pack, [['b', 1], ['1', 2], ['__proto__', 3], ['a', 4]])

  const decoded = pack.decode(encoded)
  t.assert.strictEqual(Object.getPrototypeOf(decoded), Object.prototype)
  t.assert.deepStrictEqual(decoded, { 1: 2, b: 1, a: 4 })
})

test('decoding every truncation of a map with short string keys is incomplete', function (t) {
  const pack = msgpack()
  const value = {
    abc: 1,
    1: [1.5, -300, 70000, -70000, 200, -100, Math.fround(0.5)],
    '': null,
    def: { g: 'h' }
  }
  const encoded = pack.encode(value)

  for (let i = 0; i < encoded.length; i++) {
    t.assert.throws(function () {
      pack.decode(encoded.subarray(0, i))
    }, pack.IncompleteBufferError)
  }
  t.assert.deepStrictEqual(pack.decode(encoded), value)
})
