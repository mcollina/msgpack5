const test = require('node:test')
const msgpack = require('../')

const map = new Map()
  .set('a', 1)
  .set('1', 'hello')
  .set('world', 2)
  .set('0', 'again')
  .set('01', null)

test('round-trip string-keyed Maps', function (t) {
  const encoder = msgpack({ preferMap: true })

  for (const input of [new Map(), map]) {
    const result = encoder.decode(encoder.encode(input))
    t.assert.ok(result instanceof Map)
    t.assert.deepStrictEqual(result, input)
  }
})

test('preserve iteration order of string-keyed Maps', function (t) {
  const encoder = msgpack({ preferMap: true })
  const decoded = encoder.decode(encoder.encode(map))

  t.assert.deepStrictEqual([...decoded.keys()], [...map.keys()])
})

test('user can still encode objects as ext maps', function (t) {
  const encoder = msgpack({ preferMap: true })
  const tag = 0x42

  // Polyfill Object.fromEntries for node 10
  const fromEntries = Object.fromEntries || (iterable => {
    const object = {}
    for (const [property, value] of iterable) {
      object[property] = value
    }
    return object
  })

  encoder.register(
    tag,
    Object,
    obj => encoder.encode(new Map(Object.entries(obj))),
    data => fromEntries(encoder.decode(data))
  )

  const inputs = [
    {},
    new Map(),
    { foo: 'bar' },
    new Map().set('foo', 'bar'),
    new Map().set(null, null),
    { 0: 'baz' },
    ['baz']
  ]

  for (const input of inputs) {
    const buf = encoder.encode(input)
    const result = encoder.decode(buf)

    t.assert.deepStrictEqual(result, input)
    t.assert.strictEqual(Object.getPrototypeOf(result), Object.getPrototypeOf(input))
  }
})

test('string keys of a Map are read the same way wherever the buffer is cut', function (t) {
  const encoder = msgpack({ preferMap: true })
  const input = new Map([
    ['a', 1],
    ['', 'empty key'],
    ['0', new Map([['nested', [1, 2]], ['__proto__', null]])],
    ['a key of thirty-one bytes, fixstr', 'x'],
    ['a key of thirty-two bytes: str 8 ok', 'y'],
    ['last', 'value']
  ])
  const encoded = encoder.encode(input)

  const decoded = encoder.decode(encoded)
  t.assert.deepStrictEqual(decoded, input)
  t.assert.deepStrictEqual([...decoded.keys()], [...input.keys()])

  for (let i = 1; i < encoded.length; i++) {
    t.assert.throws(function () { encoder.decode(encoded.subarray(0, i)) }, encoder.IncompleteBufferError, 'cut at ' + i)
  }
})

test('string keys after a non-string key keep their order and values', function (t) {
  const encoder = msgpack()
  const input = new Map([['b', 1], ['1', 2], [3, 'three'], ['a', 4], ['__proto__', 5], ['0', 6]])
  const encoded = encoder.encode(input)
  const decoded = encoder.decode(encoded)

  t.assert.ok(decoded instanceof Map)
  t.assert.deepStrictEqual([...decoded.entries()], [...input.entries()])
  for (let i = 1; i < encoded.length; i++) {
    t.assert.throws(function () { encoder.decode(encoded.subarray(0, i)) }, encoder.IncompleteBufferError, 'cut at ' + i)
  }
})
