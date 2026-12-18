'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

// Long strings are written before their byte length is known, into whatever
// room the writer has, and the writer starts from the size of the previous
// result. These cover both sides of the 16-bit header boundary, in UTF-16
// units and in bytes, with a writer that has no room to spare (cold) and with
// one that has plenty (warm).

function expected (str) {
  const bytes = Buffer.from(str, 'utf8')
  const len = bytes.length
  const header = len <= 0xffff
    ? Buffer.from([0xda, len >> 8, len & 0xff])
    : Buffer.from([0xdb, len >>> 24, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff])
  return Buffer.concat([header, bytes])
}

const fillers = [
  ['ASCII', 'a'],
  ['2-byte', '\u00e9'],
  ['3-byte', '\u20ac'],
  ['surrogate pair', '\ud83d\ude00'],
  ['lone surrogate', '\ud800'],
  ['ASCII then 3-byte', 'ab\u20ac'],
  ['mostly ASCII', 'a'.repeat(999) + '\u20ac']
]

// 21845 * 3 === 0xffff and 32767 * 2 === 0xfffe: the byte length crosses the
// 16-bit boundary there for 3-byte and 2-byte characters.
const lengths = [256, 257, 1000, 21844, 21845, 21846, 32767, 32768, 65534, 65535, 65536, 65537, 70000]

function build (filler, length) {
  return filler.repeat(Math.ceil(length / filler.length)).slice(0, length)
}

for (const warm of [false, true]) {
  test('long strings get the exact header for their byte length (' + (warm ? 'warm' : 'cold') + ' writer)', function (t) {
    for (const [name, filler] of fillers) {
      for (const length of lengths) {
        const pack = msgpack()
        if (warm) pack.encode('a'.repeat(300000))
        const str = build(filler, length)
        const encoded = pack.encode(str)
        const label = name + ' x ' + length
        t.assert.ok(encoded.equals(expected(str)), label)
        t.assert.strictEqual(pack.decode(encoded), Buffer.from(str, 'utf8').toString('utf8'), label)
      }
    }
  })
}

test('long strings keep their place inside a larger message', function (t) {
  const pack = msgpack()
  for (const [name, filler] of fillers) {
    for (const length of [300, 21846, 65535, 65536]) {
      const str = build(filler, length)
      const obj = { before: 1, str, after: [str, 'tail'], end: true }
      // twice: the second run starts from the size of the first result
      t.assert.deepStrictEqual(pack.decode(pack.encode(obj)), pack.decode(pack.encode(JSON.parse(JSON.stringify(obj)))), name + ' x ' + length)
      const decoded = pack.decode(pack.encode(obj))
      t.assert.strictEqual(decoded.before, 1, name)
      t.assert.strictEqual(decoded.str, Buffer.from(str, 'utf8').toString('utf8'), name + ' x ' + length)
      t.assert.strictEqual(decoded.after[0], decoded.str, name + ' x ' + length)
      t.assert.strictEqual(decoded.after[1], 'tail', name)
      t.assert.strictEqual(decoded.end, true, name)
    }
  }
})

test('a small result after a large one does not keep a large buffer alive', function (t) {
  const pack = msgpack()
  const large = pack.encode({ value: Buffer.alloc(100000, 7) })
  t.assert.strictEqual(large.length, 100000 + 5 + 7)

  const small = pack.encode({ hello: 'world' })
  t.assert.deepStrictEqual(pack.decode(small), { hello: 'world' })
  t.assert.ok(small.buffer.byteLength < 100000, 'backing store is ' + small.buffer.byteLength + ' bytes')

  // and the size is forgotten again
  const next = pack.encode({ hello: 'world' })
  t.assert.ok(next.equals(small))
})

test('a string that needed the worst case reserved does not keep it alive', function (t) {
  const pack = msgpack()
  // A cold writer has no slack, so one multi-byte character forces the retry.
  const str = 'a'.repeat(50000) + '\u20ac'
  const encoded = pack.encode(str)
  t.assert.ok(encoded.equals(expected(str)))
  t.assert.ok(encoded.buffer.byteLength < 2 * encoded.length, 'backing store is ' + encoded.buffer.byteLength + ' bytes')
})

test('results of the same encoder never share memory', function (t) {
  const pack = msgpack()
  const value = { value: Buffer.alloc(20000, 1), str: 'x'.repeat(20000) }
  const first = pack.encode(value)
  const copy = Buffer.from(first)
  const second = pack.encode({ value: Buffer.alloc(20000, 2), str: 'y'.repeat(20000) })
  t.assert.notStrictEqual(first.buffer, second.buffer)
  t.assert.ok(first.equals(copy))
})

test('large Buffers and Uint8Arrays are copied into the result', function (t) {
  for (const compatibilityMode of [false, true]) {
    const pack = msgpack({ compatibilityMode })
    for (const length of [0, 1, 255, 256, 4096, 65535, 65536, 100000]) {
      const bytes = Buffer.alloc(length)
      for (let i = 0; i < length; i++) bytes[i] = i % 251
      // a view with an offset into a larger ArrayBuffer
      const backing = new Uint8Array(length + 16)
      const view = backing.subarray(8, 8 + length)
      view.set(bytes)

      const fromBuffer = pack.encode(bytes)
      const fromView = pack.encode(view)
      t.assert.ok(fromBuffer.equals(fromView), 'length ' + length)
      t.assert.ok(fromBuffer.subarray(fromBuffer.length - length).equals(bytes), 'length ' + length)
      if (!compatibilityMode) {
        t.assert.ok(pack.decode(fromBuffer).equals(bytes), 'length ' + length)
      }

      // the result is a copy: changing the input afterwards does not change it
      const snapshot = Buffer.from(fromBuffer)
      bytes.fill(0xff)
      view.fill(0xff)
      t.assert.ok(fromBuffer.equals(snapshot), 'length ' + length)
      t.assert.ok(fromView.equals(snapshot), 'length ' + length)
    }
  }
})
