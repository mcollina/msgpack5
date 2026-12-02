'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

// Short ASCII strings are decoded in JavaScript, with a code path per length,
// and anything else by the native decoder.

function encoded (str) {
  const bytes = Buffer.from(str)
  const header = bytes.length < 32 ? [0xa0 | bytes.length] : [0xd9, bytes.length]
  return Buffer.concat([Buffer.from(header), bytes])
}

test('decoding ASCII strings of every short length', function (t) {
  const pack = msgpack()
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ~\u0000\u007f'

  for (let length = 0; length <= 40; length++) {
    for (let shift = 0; shift < alphabet.length; shift += 7) {
      const str = (alphabet.slice(shift) + alphabet).slice(0, length)
      t.assert.strictEqual(pack.decode(encoded(str)), str, 'length ' + length)
      t.assert.deepStrictEqual(pack.decode(pack.encode([str, { k: str }])), [str, { k: str }])
    }
  }
})

test('decoding short strings with a multi-byte character at every position', function (t) {
  const pack = msgpack()

  for (const char of ['\u0080', 'é', '€', '😀']) {
    for (let length = 1; length <= 40; length++) {
      for (let position = 0; position < length; position++) {
        const str = 'a'.repeat(position) + char + 'b'.repeat(length - position - 1)
        if (Buffer.byteLength(str) > 255) continue
        t.assert.strictEqual(pack.decode(encoded(str)), str)
      }
    }
  }
})

test('decoding short strings that are not valid UTF-8', function (t) {
  const pack = msgpack()

  for (let length = 1; length <= 31; length++) {
    for (let position = 0; position < length; position++) {
      const bytes = Buffer.alloc(length, 0x61)
      bytes[position] = 0xff
      const buf = Buffer.concat([Buffer.from([0xa0 | length]), bytes])
      t.assert.strictEqual(pack.decode(buf), bytes.toString('utf8'))
    }
  }
})
