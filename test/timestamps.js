'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('node:test')
const msgpack = require('../')

test('timestamp disabling', async function (t) {
  const encoder = msgpack({ disableTimestampEncoding: true })
  const timestamps = [
    [new Date('2018-01-02T03:04:05.000000000Z'), [0x80]]
  ]

  for (const testcase of timestamps) {
    const item = testcase[0]
    const expected = testcase[1]

    await t.test('encoding ' + item.toString(), async function (t) {
      const buf = encoder.encode(item).slice()
      t.assert.strictEqual(buf.length, expected.length, 'must have ' + expected.length + ' bytes')
      t.assert.strictEqual(buf[0], expected[0], 'Should return 0x80 ({}) by default')
    })
  }
})
test('encoding/decoding timestamp 64', async function (t) {
  const encoder = msgpack()
  const timestamps = [
    [new Date('2018-01-02T03:04:05.000000000Z'), [0xd6, 0xff, 0x5a, 0x4a, 0xf6, 0xa5]],
    [new Date('2038-01-19T03:14:08.000000000Z'), [0xd6, 0xff, 0x80, 0x00, 0x00, 0x00]],
    [new Date('2038-01-19T03:14:07.999000000Z'), [0xd7, 0xff, 0xee, 0x2E, 0x1F, 0x00, 0x7f, 0xff, 0xff, 0xff]],
    [new Date('2106-02-07T06:28:16.000000000Z'), [0xd7, 0xff, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]],
    [new Date('2018-01-02T03:04:05.678000000Z'), [0xd7, 0xff, 0xa1, 0xa5, 0xd6, 0x00, 0x5a, 0x4a, 0xf6, 0xa5]]
  ]

  for (const testcase of timestamps) {
    const item = testcase[0]
    const expected = testcase[1]

    await t.test('encoding ' + item.toString(), async function (t) {
      const buf = encoder.encode(item).slice()
      t.assert.strictEqual(buf.length, expected.length, 'must have ' + expected.length + ' bytes')
      switch (expected.length) {
        case 6:
          t.assert.strictEqual(buf[0], 0xd6, 'must have the correct header')
          break
        case 10:
          t.assert.strictEqual(buf[0], 0xd7, 'must have the correct header')
          break
      }
      t.assert.strictEqual(buf.readInt8(1), -1, 'must have the correct type') // Signed
      for (let j = 2; j < buf.length; j++) {
        t.assert.strictEqual(buf[j], expected[j], 'byte ' + (j - 2) + ' match')
      }
    })

    await t.test('decoding ' + item, async function (t) {
      const buf = Buffer.from(expected)
      const dt = encoder.decode(buf)
      t.assert.strictEqual(dt.toString(), item.toString(), 'must decode correctly\nDecoded:\t' + dt * 1 + '\nExp:\t' + item * 1)
    })

    await t.test('mirror test ' + item, async function (t) {
      t.assert.strictEqual(encoder.decode(encoder.encode(item)) * 1, item * 1, 'must stay the same')
    })
  }
})

test('Date-like objects are not encoded as timestamps', function (t) {
  const encoder = msgpack()
  const value = {
    getDate: function () { return new Date(0) },
    valueOf: function () { return Infinity },
    extra: 1
  }

  t.assert.strictEqual(encoder.encode(value).toString('hex'), '81a5657874726101')
})

test('timestamp encoding reads the internal Date value', function (t) {
  const encoder = msgpack()
  const value = new Date('0001-01-02T03:04:05.000000000Z')
  Object.defineProperty(value, 'valueOf', { value: function () { return Infinity } })
  Object.defineProperty(value, Symbol.toPrimitive, { value: function () { return Infinity } })

  t.assert.strictEqual(encoder.encode(value).toString('hex'), 'c70cff00000000fffffff1886f85a5')
})

test('invalid Dates are encoded without uninitialized bytes', function (t) {
  const encoder = msgpack()
  const original = Buffer.allocUnsafe

  Buffer.allocUnsafe = function (size) {
    return original.call(Buffer, size).fill(0xaa)
  }

  try {
    t.assert.strictEqual(encoder.encode(new Date(NaN)).toString('hex'), 'd6ff00000000')
  } finally {
    Buffer.allocUnsafe = original
  }
})

test('encoding/decoding timestamp 96', async function (t) {
  const encoder = msgpack()
  const timestamps = [
    [new Date('0001-01-02T03:04:05.000000000Z'), [0xc7, 0x0c, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xf1, 0x88, 0x6f, 0x85, 0xa5]],
    [new Date('1251-01-19T03:14:08.000000000Z'), [0xc7, 0x0c, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xfa, 0xb7, 0xb2, 0xdf, 0x00]],
    [new Date('1526-01-19T03:14:07.999000000Z'), [0xc7, 0x0c, 0xff, 0x3b, 0x8b, 0x87, 0xc0, 0xff, 0xff, 0xff, 0xfc, 0xbc, 0xf4, 0x34, 0x7f]],
    [new Date('1920-02-07T06:28:16.000000000Z'), [0xc7, 0x0c, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xa2, 0x23, 0xf0, 0x00]],
    [new Date('1969-01-02T03:04:05.678000000Z'), [0xc7, 0x0c, 0xff, 0x28, 0x69, 0x75, 0x80, 0xff, 0xff, 0xff, 0xff, 0xfe, 0x20, 0x49, 0x25]],
    [new Date('2514-05-30T02:04:05.678000000Z'), [0xc7, 0x0c, 0xff, 0x28, 0x69, 0x75, 0x80, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x02, 0x95]]
  ]

  for (const testcase of timestamps) {
    const item = testcase[0]
    const expected = testcase[1]

    await t.test('encoding ' + item.toString(), async function (t) {
      const buf = encoder.encode(item).slice()
      t.assert.strictEqual(buf.length, expected.length, 'must have ' + expected.length + ' bytes')
      t.assert.strictEqual(buf[0], 0xc7, 'must have the correct header')
      t.assert.strictEqual(buf.readInt8(1), 12, 'must have the correct size')
      t.assert.strictEqual(buf.readInt8(2), -1, 'must have the correct type') // Signed
      for (let j = 3; j < buf.length; j++) {
        t.assert.strictEqual(buf[j], expected[j], 'byte ' + (j - 3) + ' match')
      }
    })

    await t.test('decoding ' + item, async function (t) {
      const buf = Buffer.from(expected)
      const dt = encoder.decode(buf)
      t.assert.strictEqual(dt.toString(), item.toString(), 'must decode correctly\nDecoded:\t' + dt * 1 + '\nExp:\t' + item * 1)
    })

    await t.test('mirror test ' + item, async function (t) {
      t.assert.strictEqual(encoder.decode(encoder.encode(item)) * 1, item * 1, 'must stay the same')
    })
  }
})
