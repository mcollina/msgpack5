'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

// Entries holding undefined or a function are left out. The map header is
// written before the entries, so it has to be corrected, and possibly
// shortened, once the real count is known.

function build (total, skipped) {
  const obj = {}
  const kept = {}
  for (let i = 0; i < total; i++) {
    const key = 'k' + i
    if (i < skipped) {
      obj[key] = i % 2 === 0 ? undefined : function () {}
    } else {
      obj[key] = i
      kept[key] = i
    }
  }
  return { obj, kept }
}

test('skipped entries are not counted in the map header', function (t) {
  const pack = msgpack()
  const cases = [
    // [total keys, skipped keys, expected header bytes]
    [1, 1, [0x80]],
    [3, 1, [0x82]],
    [15, 15, [0x80]],
    [16, 1, [0x8f]], // map16 header shrinks to a fixmap
    [17, 1, [0xde, 0x00, 0x10]],
    [17, 2, [0x8f]],
    [300, 290, [0x8a]],
    [300, 100, [0xde, 0x00, 0xc8]],
    [65536, 1, [0xde, 0xff, 0xff]], // map32 header shrinks to a map16
    [65537, 1, [0xdf, 0x00, 0x01, 0x00, 0x00]],
    [65537, 65530, [0x87]] // map32 header shrinks to a fixmap
  ]

  for (const [total, skipped, header] of cases) {
    const { obj, kept } = build(total, skipped)
    const encoded = pack.encode(obj)
    const label = total + ' keys, ' + skipped + ' skipped'

    t.assert.deepStrictEqual(encoded.subarray(0, header.length), Buffer.from(header), label)
    t.assert.deepStrictEqual(encoded, pack.encode(kept), label)
    t.assert.deepStrictEqual(pack.decode(encoded), kept, label)
  }
})

test('skipped entries inside nested objects leave the siblings intact', function (t) {
  const pack = msgpack()
  const { obj, kept } = build(16, 3)
  const input = { before: 'a', nested: [obj, { deep: obj, f: function () {} }], after: 'z', gone: undefined }
  const output = { before: 'a', nested: [kept, { deep: kept }], after: 'z' }

  const encoded = pack.encode(input)
  t.assert.deepStrictEqual(encoded, pack.encode(output))
  t.assert.deepStrictEqual(pack.decode(encoded), output)
})

test('skipped entries with sorted keys', function (t) {
  const pack = msgpack({ sortKeys: true })
  const encoded = pack.encode({ c: 3, b: undefined, a: 1, d: function () {} })

  t.assert.deepStrictEqual(encoded, Buffer.from([0x82, 0xa1, 0x61, 0x01, 0xa1, 0x63, 0x03]))
})

test('only own enumerable properties are encoded', function (t) {
  const pack = msgpack()
  const obj = Object.create({ inherited: 1 })
  obj.own = 2
  Object.defineProperty(obj, 'hidden', { value: 3, enumerable: false })

  t.assert.deepStrictEqual(pack.decode(pack.encode(obj)), { own: 2 })
})

test('each property is read once', function (t) {
  const pack = msgpack()
  let reads = 0
  const obj = {
    a: 1,
    get flaky () {
      // a value that would be skipped on a second read
      return reads++ === 0 ? 'first' : undefined
    },
    z: 2
  }

  t.assert.deepStrictEqual(pack.decode(pack.encode(obj)), { a: 1, flaky: 'first', z: 2 })
  t.assert.strictEqual(reads, 1)
})
