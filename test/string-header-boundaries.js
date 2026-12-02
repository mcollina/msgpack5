'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

// The encoder writes short strings before it knows their byte length, so these
// cover every case where multi-byte characters need a larger header than the
// one the string length suggests.

function expected (str, compatibilityMode) {
  const bytes = Buffer.from(str, 'utf8')
  const len = bytes.length
  let header
  if (len < 32) {
    header = Buffer.from([0xa0 | len])
  } else if (len <= 0xff && !compatibilityMode) {
    header = Buffer.from([0xd9, len])
  } else if (len <= 0xffff) {
    header = Buffer.from([0xda, len >> 8, len & 0xff])
  } else {
    header = Buffer.from([0xdb, len >>> 24, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff])
  }
  return Buffer.concat([header, bytes])
}

const fillers = [
  ['ASCII', 'a'],
  ['2-byte', '\u00e9'],
  ['3-byte', '\u20ac'],
  ['surrogate pair', '\ud83d\ude00'],
  ['lone surrogate', '\ud800'],
  ['ASCII then 3-byte', 'ab\u20ac'],
  ['3-byte then ASCII', '\u20acab']
]

// String lengths (in UTF-16 units) around the ASCII-loop limit, every header
// boundary, and the limit of the speculative path.
const lengths = [0, 1, 2, 5, 10, 11, 15, 16, 17, 18, 30, 31, 32, 33, 84, 85, 86, 127, 128, 254, 255, 256, 257, 300]

for (const compatibilityMode of [false, true]) {
  test('strings get the exact header for their byte length (compatibilityMode: ' + compatibilityMode + ')', function (t) {
    const pack = msgpack({ compatibilityMode })

    for (const [name, filler] of fillers) {
      for (const length of lengths) {
        const str = filler.repeat(Math.ceil(length / filler.length)).slice(0, length)
        const encoded = pack.encode(str)
        const label = name + ' x ' + length
        t.assert.deepStrictEqual(encoded, expected(str, compatibilityMode), label)
        if (!compatibilityMode) {
          // Lone surrogates are replaced on the wire, as Buffer.from does.
          t.assert.strictEqual(pack.decode(encoded), Buffer.from(str, 'utf8').toString('utf8'), label)
        }
      }
    }
  })
}

test('strings keep their place inside a larger message', function (t) {
  const pack = msgpack()
  const strings = ['plain', '\u20ac'.repeat(11), 'x'.repeat(40), '\u00e9'.repeat(128), '\u20ac'.repeat(86), '']
  const encoded = pack.encode(strings)

  t.assert.deepStrictEqual(encoded, Buffer.concat([Buffer.from([0x96])].concat(strings.map((s) => expected(s, false)))))
  t.assert.deepStrictEqual(pack.decode(encoded), strings)
})

test('object keys get the exact header for their byte length', function (t) {
  const pack = msgpack()
  const keys = ['id', '\u20ac'.repeat(11), 'k'.repeat(33), '\u00e9'.repeat(128), '']
  const obj = {}
  for (const key of keys) obj[key] = true

  const parts = [Buffer.from([0x80 | keys.length])]
  for (const key of keys) parts.push(expected(key, false), Buffer.from([0xc3]))

  const encoded = pack.encode(obj)
  t.assert.deepStrictEqual(encoded, Buffer.concat(parts))
  t.assert.deepStrictEqual(pack.decode(encoded), obj)
})

test('decode short strings with a multi-byte character at any position', function (t) {
  const pack = msgpack()

  for (const wide of ['\u00e9', '\u20ac', '\ud83d\ude00']) {
    for (let length = 1; length <= 16; length++) {
      for (let position = 0; position < length; position++) {
        const str = 'a'.repeat(position) + wide + 'b'.repeat(length - position - 1)
        if (Buffer.byteLength(str) > 31) continue
        t.assert.strictEqual(pack.decode(expected(str, false)), str)
        // in an array, so the string is a value rather than the top-level item
        t.assert.deepStrictEqual(pack.decode(Buffer.concat([Buffer.from([0x91]), expected(str, false)])), [str])
      }
    }
  }
})

test('decode short strings holding invalid UTF-8', function (t) {
  const pack = msgpack()

  for (let length = 1; length <= 13; length++) {
    for (let position = 0; position < length; position++) {
      const bytes = Buffer.alloc(length, 0x61)
      bytes[position] = 0xff
      const encoded = Buffer.concat([Buffer.from([0xa0 | length]), bytes])
      t.assert.strictEqual(pack.decode(encoded), bytes.toString('utf8'))
    }
  }
})
