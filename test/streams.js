'use strict'

const Buffer = require('safe-buffer').Buffer
const test = require('tape').test
const msgpack = require('../')
const BufferList = require('bl')

test('must send an object through', function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = { hello: 'world' }

  encoder.pipe(decoder)

  decoder.on('data', function (chunk) {
    t.deepEqual(chunk, data)
  })

  encoder.end(data)
})

test('must send three objects through', function (t) {
  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = [
    { hello: 1 },
    { hello: 2 },
    { hello: 3 }
  ]

  t.plan(data.length)

  decoder.on('data', function (chunk) {
    t.deepEqual(chunk, data.shift())
  })

  data.forEach(encoder.write.bind(encoder))

  encoder.pipe(decoder)

  encoder.end()
})

test('end-to-end', function (t) {
  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = [
    { hello: 1 },
    { hello: 2 },
    { hello: 3 }
  ]

  t.plan(data.length)

  decoder.on('data', function (chunk) {
    t.deepEqual(chunk, data.shift())
  })

  data.forEach(encoder.write.bind(encoder))

  encoder.end()

  encoder.pipe(decoder)
})

test('encoding error wrapped', function (t) {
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
    t.equal(err.message, 'muahha')
  })

  encoder.end(data)
})

test('decoding error wrapped', function (t) {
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
    t.equal(err.message, 'muahha')
  })

  encoder.end(data)

  encoder.pipe(decoder)
})

test('decoding error wrapped', function (t) {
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
    t.equal(err.message, 'muahha')
  })

  encoder.end(data)

  encoder.pipe(decoder)
})

test('concatenated buffers work', function (t) {
  const pack = msgpack()
  const encoder = pack.encoder()
  const decoder = pack.decoder()
  const data = [
    { hello: 1 },
    { hello: 2 },
    { hello: 3 }
  ]

  t.plan(data.length)

  const bl = new BufferList()
  encoder.on('data', bl.append.bind(bl))

  data.forEach(encoder.write.bind(encoder))

  decoder.on('data', function (d) {
    t.deepEqual(d, data.shift())
  })

  encoder.once('finish', function () {
    const buf = bl.slice()
    decoder.write(buf)
  })

  encoder.end()
})

test('map32 header split across chunks', function (t) {
  t.plan(2)

  const decoder = msgpack().decoder()

  decoder.on('data', function (value) {
    t.deepEqual(value, {}, 'must decode the map')
  })

  decoder.on('error', function (err) {
    t.fail(err.message)
  })

  decoder.on('end', function () {
    t.pass('must end normally')
  })

  const encoded = [0xdf, 0x00, 0x00, 0x00, 0x00]
  encoded.forEach(function (byte) {
    decoder.write(Buffer.from([byte]))
  })
  decoder.end()
})

test('many concatenated values do not overflow the stack', function (t) {
  t.plan(2)

  const total = 50000
  const decoder = msgpack().decoder()
  let decoded = 0

  decoder.on('data', function () {
    decoded++
  })

  decoder.write(Buffer.alloc(total, 0x01), function (err) {
    t.error(err, 'must decode without an error')
    t.equal(decoded, total, 'must decode every value')
  })
})

test('incomplete containers resume without decoding elements again', function (t) {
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

  decoder.on('data', function (result) {
    t.deepEqual(result, { values: values.map(function (value) { return value.value }) })
    t.equal(decodeCalls, values.length, 'each completed element is decoded once')
  })

  const encoded = pack.encode({ values })
  for (let i = 0; i < encoded.length; i++) {
    decoder.write(encoded.slice(i, i + 1))
    maxBuffered = Math.max(maxBuffered, decoder._chunks.length)
  }
  t.ok(maxBuffered <= 6, 'only the current incomplete value remains buffered')
  decoder.end()
})

test('malformed extension payloads are rejected once and not retried', function (t) {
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
  const cuts = malformed.length + 1
  t.plan(3 + cuts * 5)

  let directError
  try {
    pack.decode(malformed)
  } catch (err) {
    directError = err
  }
  t.equal(directError && directError.message, 'Malformed extension payload', 'direct decode rejects the payload')
  t.notOk(directError instanceof pack.IncompleteBufferError, 'direct decode reports a terminal error')
  t.equal(decodeCalls, 1, 'direct decode invokes the extension decoder once')

  for (let cut = 0; cut <= malformed.length; cut++) {
    decodeCalls = 0
    const decoder = pack.decoder()
    let decoded = 0

    decoder.on('data', function () {
      decoded++
    })

    decoder.on('error', function (err) {
      t.equal(err.message, 'Malformed extension payload', 'cut at ' + cut)
      t.notOk(err instanceof pack.IncompleteBufferError, 'cut at ' + cut)
      t.equal(decodeCalls, 1, 'cut at ' + cut)
    })

    decoder.on('close', function () {
      t.equal(decoded, 0, 'cut at ' + cut)
      t.ok(decoder.destroyed, 'cut at ' + cut)
    })

    if (cut > 0) decoder.write(malformed.slice(0, cut))
    if (!decoder.destroyed) decoder.write(malformed.slice(cut))
    for (let i = 0; i < 5 && !decoder.destroyed; i++) decoder.write(Buffer.from([0x01]))
  }
})

test('nil processing works', function (t) {
  t.plan(3)

  const pack = msgpack()
  const decoder = pack.decoder({ wrap: true })
  let decodedItemIndex = 0

  decoder.on('data', function (chunk) {
    decodedItemIndex++
    t.deepEqual(chunk.value, decodedItemIndex === 1 ? null : false)
  })

  decoder.on('end', function () {
    t.equal(decodedItemIndex, 2)
  })

  decoder.write(Buffer.from([0xc0, 0xc2]))
  decoder.end()
})

test('encoder wrap mode works', function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder({ wrap: true })
  const decoder = pack.decoder()
  const data = { hello: 'world' }
  const wrappedData = { value: data }

  encoder.pipe(decoder)

  decoder.on('data', function (chunk) {
    t.deepEqual(chunk, data)
  })

  encoder.end(wrappedData)
})

test('encoder/decoder wrap mode must send an object through', function (t) {
  t.plan(1)

  const pack = msgpack()
  const encoder = pack.encoder({ wrap: true })
  const decoder = pack.decoder({ wrap: true })
  const data = { value: { hello: 'world' } }

  encoder.pipe(decoder)

  decoder.on('data', function (chunk) {
    t.deepEqual(chunk, data)
  })

  encoder.end(data)
})

test('encoder pack null', function (t) {
  t.plan(2)
  const pack = msgpack()
  const encoder = pack.encoder({ wrap: true })
  const decoder = pack.decoder({ wrap: true })

  encoder.pipe(decoder)

  let decodedItemIndex = 0
  decoder.on('data', function (chunk) {
    decodedItemIndex++
    t.deepEqual(chunk.value, null)
  })

  decoder.on('end', function () {
    t.equal(decodedItemIndex, 1)
  })

  encoder.write({ value: null })
  encoder.end()
})
