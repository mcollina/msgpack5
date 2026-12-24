'use strict'

const Buffer = require('safe-buffer').Buffer
const { once } = require('node:events')
const test = require('node:test')
const msgpack = require('../')
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')

test('must send an object through', async function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = { hello: 'world' }

  decoder.on('data', function (chunk) {
    t.assert.deepStrictEqual(chunk, data)
  })

  const done = once(decoder, 'end')
  encoder.pipe(decoder)
  encoder.end(data)
  await done
})

test('must send three objects through', async function (t) {
  t.plan(3)

  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = [
    { hello: 1 },
    { hello: 2 },
    { hello: 3 }
  ]

  decoder.on('data', function (chunk) {
    t.assert.deepStrictEqual(chunk, data.shift())
  })

  const done = once(decoder, 'end')
  data.forEach(encoder.write.bind(encoder))

  encoder.pipe(decoder)

  encoder.end()
  await done
})

test('end-to-end', async function (t) {
  t.plan(3)

  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = [
    { hello: 1 },
    { hello: 2 },
    { hello: 3 }
  ]

  decoder.on('data', function (chunk) {
    t.assert.deepStrictEqual(chunk, data.shift())
  })

  const done = once(decoder, 'end')

  data.forEach(encoder.write.bind(encoder))

  encoder.end()

  encoder.pipe(decoder)
  await done
})

test('encoding error wrapped', async function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder()
  const data = new MyType()

  function MyType () {
  }

  function mytypeEncode () {
    throw new Error('muahha')
  }

  function mytypeDecode () {
  }

  pack.register(0x42, MyType, mytypeEncode, mytypeDecode)

  encoder.on('error', function (err) {
    t.assert.strictEqual(err.message, 'muahha')
  })

  const done = once(encoder, 'error')
  encoder.end(data)
  await done
})

test('decoding error wrapped', async function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = new MyType()

  function MyType () {
  }

  function mytypeEncode () {
    return Buffer.allocUnsafe(0)
  }

  function mytypeDecode () {
    throw new Error('muahha')
  }

  pack.register(0x42, MyType, mytypeEncode, mytypeDecode)

  decoder.on('error', function (err) {
    t.assert.strictEqual(err.message, 'muahha')
  })

  encoder.end(data)

  encoder.pipe(decoder)
  await once(decoder, 'error')
})

test('decoding error wrapped', async function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder({ header: false })
  const decoder = pack.decoder({ header: false })
  const data = new MyType()

  function MyType () {
  }

  function mytypeEncode () {
    return Buffer.allocUnsafe(0)
  }

  function mytypeDecode () {
    throw new Error('muahha')
  }

  pack.register(0x42, MyType, mytypeEncode, mytypeDecode)

  decoder.on('error', function (err) {
    t.assert.strictEqual(err.message, 'muahha')
  })

  encoder.end(data)

  encoder.pipe(decoder)
  await once(decoder, 'error')
})

test('concatenated buffers work', async function (t) {
  t.plan(3)

  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = [
    { hello: 1 },
    { hello: 2 },
    { hello: 3 }
  ]

  const chunks = new DynamicBuffer()
  encoder.on('data', chunks.append.bind(chunks))

  data.forEach(encoder.write.bind(encoder))

  const done = new Promise((resolve, reject) => {
    decoder.on('data', function (d) {
      t.assert.deepStrictEqual(d, data.shift())
      if (data.length === 0) resolve()
    })
    decoder.on('error', reject)
  })

  encoder.once('finish', function () {
    const buf = chunks.slice()
    decoder.write(buf)
  })

  encoder.end()
  await done
})

test('map32 header split across chunks', async function (t) {
  t.plan(2)

  const decoder = msgpack().decoder()

  const done = new Promise((resolve, reject) => {
    decoder.on('data', function (value) {
      t.assert.deepStrictEqual(value, {}, 'must decode the map')
    })

    decoder.on('error', function (err) {
      reject(err)
    })

    decoder.on('end', function () {
      t.assert.ok(true, 'must end normally')
      resolve()
    })
  })

  const encoded = [0xdf, 0x00, 0x00, 0x00, 0x00]
  encoded.forEach(function (byte) {
    decoder.write(Buffer.from([byte]))
  })
  decoder.end()
  await done
})

test('many concatenated values do not overflow the stack', async function (t) {
  t.plan(2)

  const total = 50000
  const decoder = msgpack().decoder()
  let decoded = 0

  decoder.on('data', function () {
    decoded++
  })

  await new Promise((resolve, reject) => {
    decoder.write(Buffer.alloc(total, 0x01), function (err) {
      try {
        t.assert.ifError(err, 'must decode without an error')
        t.assert.strictEqual(decoded, total, 'must decode every value')
        resolve()
      } catch (e) {
        reject(e)
      }
    })
  })
})

test('incomplete containers resume without decoding elements again', async function (t) {
  t.plan(3)

  const pack = msgpack()
  const decoder = pack.decoder()
  const values = []
  let decodeCalls = 0
  let maxBuffered = 0

  function MyType (value) {
    this.value = value
  }

  pack.register(0x42, MyType, function (obj) {
    return Buffer.from([obj.value])
  }, function (buf) {
    decodeCalls++
    return buf.readUInt8(0)
  })

  for (let i = 0; i < 100; i++) {
    values.push(new MyType(i))
  }

  const done = new Promise((resolve, reject) => {
    decoder.on('data', function (result) {
      t.assert.deepStrictEqual(result, { values: values.map(function (value) { return value.value }) })
      t.assert.strictEqual(decodeCalls, values.length, 'each completed element is decoded once')
      resolve()
    })
    decoder.on('error', reject)
  })

  const encoded = pack.encode({ values })
  for (let i = 0; i < encoded.length; i++) {
    decoder.write(encoded.slice(i, i + 1))
    maxBuffered = Math.max(maxBuffered, decoder._chunks.length)
  }
  t.assert.ok(maxBuffered <= 6, 'only the current incomplete value remains buffered')
  decoder.end()
  await done
})
test('nil processing works', async function (t) {
  t.plan(3)

  const pack = msgpack()
  const decoder = pack.decoder({ wrap: true })
  let decodedItemIndex = 0

  decoder.on('data', function (chunk) {
    decodedItemIndex++
    t.assert.deepStrictEqual(chunk.value, decodedItemIndex === 1 ? null : false)
  })

  const done = once(decoder, 'end')
  decoder.on('end', function () {
    t.assert.strictEqual(decodedItemIndex, 2)
  })

  decoder.write(Buffer.from([0xc0, 0xc2]))
  decoder.end()
  await done
})

test('encoder wrap mode works', async function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder({ wrap: true })
  const decoder = pack.decoder()
  const data = { hello: 'world' }
  const wrappedData = { value: data }

  encoder.pipe(decoder)

  decoder.on('data', function (chunk) {
    t.assert.deepStrictEqual(chunk, data)
  })

  const done = once(decoder, 'end')
  encoder.end(wrappedData)
  await done
})

test('encoder/decoder wrap mode must send an object through', async function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder({ wrap: true })
  const decoder = pack.decoder({ wrap: true })
  const data = { value: { hello: 'world' } }

  encoder.pipe(decoder)

  decoder.on('data', function (chunk) {
    t.assert.deepStrictEqual(chunk, data)
  })

  const done = once(decoder, 'end')
  encoder.end(data)
  await done
})

test('encoder pack null', async function (t) {
  t.plan(2)
  const pack = msgpack()
  const encoder = pack.encoder({ wrap: true })
  const decoder = pack.decoder({ wrap: true })

  encoder.pipe(decoder)

  let decodedItemIndex = 0
  decoder.on('data', function (chunk) {
    decodedItemIndex++
    t.assert.deepStrictEqual(chunk.value, null)
  })

  decoder.on('end', function () {
    t.assert.strictEqual(decodedItemIndex, 1)
  })

  const done = once(decoder, 'end')
  encoder.write({ value: null })
  encoder.end()
  await done
})

function collect (decoder) {
  const values = []
  decoder.on('data', function (value) {
    values.push(value)
  })
  return values
}

test('several values in one chunk', async function (t) {
  const pack = msgpack()
  const decoder = pack.decoder()
  const data = [{ hello: 'world' }, [1, 2, 3], 'str', 42, { nested: { list: ['a', 'b'] } }, Buffer.from('bin')]
  const values = collect(decoder)

  const done = once(decoder, 'end')
  decoder.end(Buffer.concat(data.map(pack.encode)))
  await done

  t.assert.deepStrictEqual(values, data)
})

test('a chunk ending in the middle of a value, at every position', async function (t) {
  const pack = msgpack()
  const data = [{ hello: 'world', list: [1, 'two', { three: 3 }] }, 'x'.repeat(40), [[], {}, [null]], { last: true }]
  const encoded = Buffer.concat(data.map(pack.encode))

  for (let cut = 0; cut <= encoded.length; cut++) {
    const decoder = pack.decoder()
    const values = collect(decoder)

    const done = once(decoder, 'end')
    decoder.write(encoded.subarray(0, cut))
    decoder.write(encoded.subarray(cut))
    decoder.end()
    await done

    t.assert.deepStrictEqual(values, data, 'split at ' + cut)
  }
})

test('values in a chunk are wrapped when asked', async function (t) {
  const pack = msgpack()
  const decoder = pack.decoder({ wrap: true })
  const values = collect(decoder)

  const done = once(decoder, 'end')
  decoder.end(Buffer.concat([pack.encode(null), pack.encode(1), pack.encode(null)]))
  await done

  t.assert.deepStrictEqual(values, [{ value: null }, { value: 1 }, { value: null }])
})

test('values before a malformed one in the same chunk are emitted', async function (t) {
  const pack = msgpack()
  const decoder = pack.decoder()
  const values = collect(decoder)

  const failed = once(decoder, 'error')
  decoder.write(Buffer.concat([pack.encode({ a: 1 }), pack.encode([1, 2]), Buffer.from([0x92, 0x01, 0xc1]), pack.encode('unreached')]))
  const [err] = await failed

  t.assert.strictEqual(err.message, '0xc1 is a reserved MessagePack byte')
  t.assert.deepStrictEqual(values, [{ a: 1 }, [1, 2]])
})

test('decoding limits apply to values decoded from a single chunk', async function (t) {
  const pack = msgpack({ maxDepth: 2, maxArrayLength: 3 })

  for (const [bytes, message] of [
    [[0x91, 0x91, 0x91, 0x01], 'Maximum decode depth exceeded'],
    [[0x94, 0x01, 0x02, 0x03, 0x04], 'array length 4 exceeds configured limit of 3']
  ]) {
    const decoder = pack.decoder()
    const values = collect(decoder)

    const failed = once(decoder, 'error')
    decoder.write(Buffer.concat([pack.encode([1]), Buffer.from(bytes)]))
    const [err] = await failed

    t.assert.strictEqual(err.message, message)
    t.assert.deepStrictEqual(values, [[1]])
  }
})

test('each extension value is decoded once, however the chunks fall', async function (t) {
  const pack = msgpack()
  let decodeCalls = 0

  function MyType (value) {
    this.value = value
  }

  pack.register(0x42, MyType, function (obj) {
    return Buffer.from([obj.value])
  }, function (buf) {
    decodeCalls++
    return buf.readUInt8(0)
  })

  const items = []
  for (let i = 0; i < 20; i++) items.push(new MyType(i))
  const expected = items.map(function (item) { return item.value })
  const encoded = Buffer.concat([pack.encode(items), pack.encode(items)])

  for (let cut = 0; cut <= encoded.length; cut++) {
    const decoder = pack.decoder()
    const values = collect(decoder)
    decodeCalls = 0

    const done = once(decoder, 'end')
    decoder.write(encoded.subarray(0, cut))
    decoder.write(encoded.subarray(cut))
    decoder.end()
    await done

    t.assert.deepStrictEqual(values, [expected, expected], 'split at ' + cut)
    t.assert.strictEqual(decodeCalls, 2 * items.length, 'split at ' + cut)
  }
})

test('an extension decoder may call decode while a stream is decoding', async function (t) {
  const pack = msgpack()

  function Wrapped (value) {
    this.value = value
  }

  pack.register(0x42, Wrapped, function (obj) {
    return pack.encode(obj.value)
  }, function (buf) {
    return new Wrapped(pack.decode(buf))
  })

  const data = [new Wrapped({ inner: 'value' }), 'a string after the extension', { key: 'value' }]
  const encoded = pack.encode(data)

  // in one chunk, and split so the incremental decoder takes over
  for (const chunks of [[encoded], [encoded.subarray(0, 1), encoded.subarray(1)]]) {
    const decoder = pack.decoder()
    const values = collect(decoder)

    const done = once(decoder, 'end')
    for (const chunk of chunks) decoder.write(chunk)
    decoder.end()
    await done

    t.assert.deepStrictEqual(values, [data])
  }
})

test('a malformed extension payload is rejected once and not retried', async function (t) {
  const pack = msgpack()
  let decodeCalls = 0

  function Wrapped (value) {
    this.value = value
  }

  pack.register(0x42, Wrapped, function (obj) {
    return pack.encode(obj.value)
  }, function (buf) {
    decodeCalls++
    return new Wrapped(pack.decode(buf))
  })

  // A complete ext32 value whose payload is an array still missing an item.
  const malformed = Buffer.from([0xc9, 0, 0, 0, 2, 0x42, 0x92, 0x01])

  for (const input of [malformed, new DynamicBuffer(malformed)]) {
    decodeCalls = 0
    t.assert.throws(function () { pack.decode(input) }, /Malformed extension payload/)
    t.assert.strictEqual(decodeCalls, 1)
  }

  for (let cut = 0; cut <= malformed.length; cut++) {
    decodeCalls = 0
    const decoder = pack.decoder()
    const values = collect(decoder)
    const failed = once(decoder, 'error')
    const closed = new Promise(resolve => decoder.once('close', resolve))

    if (cut > 0) decoder.write(malformed.subarray(0, cut))
    if (!decoder.destroyed) decoder.write(malformed.subarray(cut))
    for (let i = 0; i < 5 && !decoder.destroyed; i++) decoder.write(Buffer.from([0x01]))

    const [err] = await failed
    await closed

    t.assert.strictEqual(err.message, 'Malformed extension payload', 'cut at ' + cut)
    t.assert.ok(!(err instanceof pack.IncompleteBufferError), 'cut at ' + cut)
    t.assert.strictEqual(decodeCalls, 1, 'cut at ' + cut)
    t.assert.deepStrictEqual(values, [], 'cut at ' + cut)
    t.assert.ok(decoder.destroyed, 'cut at ' + cut)
  }
})

test('every kind of value, in one chunk and one byte at a time', async function (t) {
  const pack = msgpack()
  const manyKeys = {}
  for (let i = 0; i < 20; i++) manyKeys['key' + i] = i
  const data = [
    [null, true, false, 0, 127, 128, 255, 256, 65535, 65536, 4294967295, 4294967296, -1, -32, -33, -128, -129, -32768, -32769, -2147483649, 1.5, 1.1],
    ['', 'short', 's'.repeat(31), 's'.repeat(32), 's'.repeat(255), 's'.repeat(256), 's'.repeat(70000)],
    [Buffer.alloc(0), Buffer.alloc(255, 1), Buffer.alloc(256, 2), Buffer.alloc(70000, 3)],
    [new Date(1e12), new Date(1e12 + 1), new Date(-1e12)],
    { fixmap: {}, map16: manyKeys, array16: new Array(20).fill(7), nested: [[[{ a: [{}] }]]] },
    new Map([[1, 'one'], ['two', 2]])
  ]
  const encoded = Buffer.concat(data.map(pack.encode))

  for (const chunkSize of [encoded.length, 1]) {
    const decoder = pack.decoder()
    const values = collect(decoder)

    const done = once(decoder, 'end')
    for (let i = 0; i < encoded.length; i += chunkSize) decoder.write(encoded.subarray(i, i + chunkSize))
    decoder.end()
    await done

    t.assert.deepStrictEqual(values, data)
  }
})

test('values split across chunks are wrapped when asked', async function (t) {
  const pack = msgpack()
  const decoder = pack.decoder({ wrap: true })
  const values = collect(decoder)
  const encoded = Buffer.concat([pack.encode(null), pack.encode([null, 1]), pack.encode(null)])

  const done = once(decoder, 'end')
  for (let i = 0; i < encoded.length; i++) decoder.write(encoded.subarray(i, i + 1))
  decoder.end()
  await done

  t.assert.deepStrictEqual(values, [{ value: null }, { value: [null, 1] }, { value: null }])
})

test('decoding limits and malformed input in values split across chunks', async function (t) {
  const pack = msgpack({ maxDepth: 2, maxArrayLength: 3 })

  for (const [bytes, message] of [
    [[0x91, 0x91, 0x91, 0x01], 'Maximum decode depth exceeded'],
    [[0x94, 0x01, 0x02, 0x03, 0x04], 'array length 4 exceeds configured limit of 3'],
    [[0x92, 0x01, 0xc1], '0xc1 is a reserved MessagePack byte']
  ]) {
    const decoder = pack.decoder()
    const values = collect(decoder)
    const encoded = Buffer.concat([pack.encode([1]), Buffer.from(bytes)])

    const failed = once(decoder, 'error')
    for (let i = 0; i < encoded.length && !decoder.destroyed; i++) decoder.write(encoded.subarray(i, i + 1))
    const [err] = await failed

    t.assert.strictEqual(err.message, message)
    t.assert.deepStrictEqual(values, [[1]])
  }
})

test('many values across chunks of every size', async function (t) {
  const pack = msgpack()
  const data = []
  for (let i = 0; i < 40; i++) {
    data.push({ id: i, name: 'item-' + i, tags: ['a', 'b'].slice(0, i % 3), note: i % 4 === 0 ? 'n'.repeat(i) : null }, i, 'str' + i)
  }
  const encoded = Buffer.concat(data.map(pack.encode))

  for (let chunkSize = 1; chunkSize <= 64; chunkSize++) {
    const decoder = pack.decoder()
    const values = collect(decoder)

    const done = once(decoder, 'end')
    for (let i = 0; i < encoded.length; i += chunkSize) decoder.write(encoded.subarray(i, i + chunkSize))
    decoder.end()
    await done

    t.assert.deepStrictEqual(values, data, 'chunks of ' + chunkSize)
  }
})

test('a decoder built on a wrapped decode function', async function (t) {
  const pack = msgpack()
  const wrapped = {
    decode: function (buf, state) {
      return pack.decode(buf, state)
    },
    IncompleteBufferError: pack.IncompleteBufferError
  }
  const data = [{ a: 1 }, [1, 2, 3], 'str']
  const encoded = Buffer.concat(data.map(pack.encode))

  for (const chunkSize of [encoded.length, 3]) {
    const decoder = pack.decoder.call(wrapped)
    const values = collect(decoder)

    const done = once(decoder, 'end')
    for (let i = 0; i < encoded.length; i += chunkSize) decoder.write(encoded.subarray(i, i + chunkSize))
    decoder.end()
    await done

    t.assert.deepStrictEqual(values, data)
  }
})

// The decoder is in object mode, so it is handed whatever was written.

function chunkKinds () {
  const arrayBuffer = function (buf) {
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)
  }
  const offsetView = function (buf) {
    // a view in the middle of a larger ArrayBuffer
    const backing = new Uint8Array(buf.length + 7).fill(0xc1)
    backing.set(buf, 3)
    return new Uint8Array(backing.buffer, 3, buf.length)
  }

  return [
    ['Uint8Array', function (buf) { return new Uint8Array(buf) }],
    ['Uint8Array view with an offset', offsetView],
    ['DataView', function (buf) { return new DataView(arrayBuffer(buf)) }],
    ['ArrayBuffer', arrayBuffer],
    ['DynamicBuffer', function (buf) { return new DynamicBuffer(buf) }],
    ['DynamicBuffer of several buffers', function (buf) {
      const middle = buf.length >> 1
      return new DynamicBuffer([buf.subarray(0, middle), buf.subarray(middle)])
    }],
    ['partly consumed DynamicBuffer', function (buf) {
      const list = new DynamicBuffer([Buffer.from([0xc1, 0xc1]), buf])
      list.consume(2)
      return list
    }]
  ]
}

for (const [kind, convert] of chunkKinds()) {
  test('decodes chunks written as ' + kind, async function (t) {
    const pack = msgpack()
    const data = [{ hello: 'world', bin: Buffer.from('binary') }, ['a', 'longer string '.repeat(4)], 'str', 42]
    const encoded = Buffer.concat(data.map(pack.encode))

    // whole, split in the middle of a value, and mixed with plain Buffers
    const splits = [
      [convert(encoded)],
      [convert(encoded.subarray(0, 9)), convert(encoded.subarray(9, 30)), convert(encoded.subarray(30))],
      [encoded.subarray(0, 9), convert(encoded.subarray(9, 30)), encoded.subarray(30)]
    ]

    for (const chunks of splits) {
      const decoder = pack.decoder()
      const values = collect(decoder)

      const done = once(decoder, 'end')
      for (const chunk of chunks) decoder.write(chunk)
      decoder.end()
      await done

      t.assert.deepStrictEqual(values, data)
      t.assert.ok(Buffer.isBuffer(values[0].bin), 'binary values are Buffers')
    }
  })
}

test('decodes Uint8Array chunks with a wrapped decode function', async function (t) {
  const pack = msgpack()
  const wrapped = {
    decode: function (buf, state) {
      return pack.decode(buf, state)
    },
    IncompleteBufferError: pack.IncompleteBufferError
  }
  const data = [{ hello: 'world' }, 'str']
  const encoded = Buffer.concat(data.map(pack.encode))
  const decoder = pack.decoder.call(wrapped)
  const values = collect(decoder)

  const done = once(decoder, 'end')
  decoder.write(new Uint8Array(encoded.subarray(0, 4)))
  decoder.write(new Uint8Array(encoded.subarray(4)))
  decoder.end()
  await done

  t.assert.deepStrictEqual(values, data)
})

test('empty chunks are ignored', async function (t) {
  const pack = msgpack()
  const decoder = pack.decoder()
  const values = collect(decoder)
  const encoded = pack.encode({ hello: 'world' })

  const done = once(decoder, 'end')
  decoder.write('')
  decoder.write(new Uint8Array(0))
  decoder.write(encoded.subarray(0, 4))
  decoder.write(new DynamicBuffer())
  decoder.write(Buffer.alloc(0))
  decoder.write(encoded.subarray(4))
  decoder.end()
  await done

  t.assert.deepStrictEqual(values, [{ hello: 'world' }])
})

test('a chunk that cannot be read as bytes errors the stream', async function (t) {
  const pack = msgpack()

  for (const chunk of [{}, true, Symbol('chunk')]) {
    const decoder = pack.decoder()
    const values = collect(decoder)

    const failed = once(decoder, 'error')
    decoder.write(pack.encode({ hello: 'world' }))
    decoder.write(chunk)
    const [err] = await failed

    t.assert.ok(err instanceof TypeError)
    t.assert.deepStrictEqual(values, [{ hello: 'world' }])
  }
})
