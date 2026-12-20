'use strict'

const Buffer = require('safe-buffer').Buffer
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const { markAsUntransferable } = require('worker_threads')
const byteViewLength = require('./binary.js').byteViewLength

const MAX_UINT32 = 0xffffffff
const getDynamicBuffers = Object.getOwnPropertyDescriptor(DynamicBuffer.prototype, 'buffers').get
const getMapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get
const mapEntries = Map.prototype.entries
const mapKeys = Map.prototype.keys

function binaryLength (value) {
  if (DynamicBuffer.isDynamicBuffer(value)) {
    let length = 0
    const buffers = getDynamicBuffers.call(value)
    for (let i = 0; i < buffers.length; i++) length += binaryLength(buffers[i])
    return length
  }

  if (value instanceof Uint8Array) return byteViewLength(value)

  throw new TypeError('binary data must be a Buffer, Uint8Array, or DynamicBuffer')
}

// Strings up to this many UTF-16 units are copied with a JavaScript loop when
// they are pure ASCII, which is cheaper than crossing into native code.
const ASCII_LOOP_MAX = 16
// Strings shorter than this are written before their byte length is known (see
// Writer#writeString). The cap bounds the worst-case over-reservation, which
// is three bytes per UTF-16 unit.
const SPECULATIVE_MAX = 256
// A writer that expects a large result, going by the size of the previous
// encode(), starts in a buffer of its own of that size (capped, so one huge
// value does not pin memory forever) instead of the shared slab.
const MAX_INITIAL_SIZE = 1024 * 1024
// A finished buffer at least this large that is less than half full is copied
// to an exact-size one, so a small result never keeps a large allocation alive.
const TRIM_MIN = 4096

module.exports = function buildEncode (encodingTypes, options) {
  let sizeHint = 0
  let sharedBuffer = null
  let sharedInUse = false
  const mapExtension = options.mapExtension
  // Only the first Map that will not come back as a Map is reported.
  let warnOnStringKeys = mapExtension === undefined && !options.preferMap

  function encode (obj) {
    if (obj === undefined) throw new Error('undefined is not encodable in msgpack!')

    // Payloads of a given encoder tend to be alike. When the previous result
    // was too large to stay in the slab, start in a buffer of that size: such a
    // writer never has to grow, which costs an allocation and a copy of
    // everything written so far.
    const writer = new Writer(sizeHint)
    encodeValue(writer, obj)
    const size = writer.offset - writer.start
    sizeHint = size <= SLAB_RESULT_MAX
      ? 0
      : size >= MAX_INITIAL_SIZE ? MAX_INITIAL_SIZE : size + (size >>> 3)
    return writer.finish()
  }

  function encodeShared (obj) {
    if (obj === undefined) throw new Error('undefined is not encodable in msgpack!')

    // Extension encoders may call encodeShared() again. The outer value still
    // owns the reusable buffer, so a nested call uses the regular encoder and
    // returns an independent result for the extension to consume.
    if (sharedInUse) return encode(obj)

    sharedInUse = true
    const writer = new Writer(0, sharedBuffer)
    try {
      encodeValue(writer, obj)
      return writer.finishShared()
    } finally {
      // Keep a grown buffer after both successful and failed encodes. A call to
      // encodeShared invalidates the previous result as soon as writing starts.
      sharedBuffer = writer.buffer
      sharedInUse = false
    }
  }

  encode.shared = encodeShared
  return encode

  function encodeValue (writer, obj) {
    const type = typeof obj
    // Primitive types are the most common, so dispatch on typeof first (a
    // single check) before any strict-equality probes. Note typeof null is
    // 'object', so null is handled explicitly after the primitives.
    if (type === 'string') { writer.writeString(obj, options); return }
    if (type === 'number') return encodeNumber(writer, obj, options)
    if (type === 'boolean') { writer.writeUInt8(obj ? 0xc3 : 0xc2); return }
    if (obj === null) { writer.writeUInt8(0xc0); return }

    if (Array.isArray(obj)) return encodeArray(writer, obj, encodeValue)

    if (type === 'object') {
      if (obj instanceof Map) {
        if (mapExtension !== undefined) return encodeMapExt(writer, obj, mapExtension, encodeValue)
        if (warnOnStringKeys && hasOnlyStringKeys(obj)) {
          warnOnStringKeys = false
          console.warn('Map with string only keys will be deserialized as an object! Set the mapExtension option to round-trip Maps.')
        }
        return encodeMap(writer, obj, encodeValue)
      }

      if (obj instanceof Uint8Array) {
        const length = binaryLength(obj)
        if (length > MAX_UINT32) throw new RangeError('binary data cannot exceed 0xffffffff bytes')
        const getBufferHeader = options.compatibilityMode ? writeCompatibleBufferHeader : writeBufferHeader
        getBufferHeader(writer, length)
        // writeBytes copies the bytes straight into the output, so there is no
        // need to snapshot a Buffer or Uint8Array first.
        writer.writeBytes(obj, length)
        return
      }

      if (encodeExt(writer, obj, encodingTypes)) return
      return encodeObject(writer, obj, options, encodeValue)
    }

    throw new Error('not implemented yet')
  }
}

function encodeArray (writer, array, encodeValue) {
  const length = array.length
  writeHeader(writer, length, 0x90, 0xdc)

  for (let i = 0; i < length; i++) {
    if (!(i in array)) {
      throw new Error('Sparse arrays are not encodable in msgpack')
    }
    encodeValue(writer, array[i])
  }
}

function hasOnlyStringKeys (map) {
  for (const key of mapKeys.call(map)) {
    if (typeof key !== 'string') return false
  }
  return true
}

function encodeMap (writer, map, encodeValue) {
  writeHeader(writer, getMapSize.call(map), 0x80, 0xde)

  for (const [key, value] of mapEntries.call(map)) {
    encodeValue(writer, key)
    encodeValue(writer, value)
  }
}

// The largest ext header: the ext 32 tag, a four-byte length and the type.
const MAX_EXT_HEADER = 6

function extHeaderSize (length) {
  if (length === 1 || length === 2 || length === 4 || length === 8 || length === 16) return 2
  return length < 256 ? 3 : length < 0x10000 ? 4 : 6
}

// Encode a Map as an extension whose payload is the Map as a regular
// MessagePack map, so that it can be told apart from a plain object. The ext
// header precedes the payload and depends on its size, which is not known
// until the entries have been encoded. They are written straight into the
// writer, with no intermediate buffer, after room for the header that a Map of
// that many entries most likely needs, and moved only if the guess was wrong.
function encodeMapExt (writer, map, type, encodeValue) {
  const size = getMapSize.call(map)
  // An empty map is one byte (fixext 1); a few entries usually stay under 256
  // bytes (ext 8).
  const guess = size === 0 ? 2 : size < 16 ? 3 : size < 4096 ? 4 : MAX_EXT_HEADER
  // Kept relative to the start of the value, because the writer may move to
  // another buffer while the entries are encoded.
  const position = writer.offset - writer.start
  writer._ensure(guess)
  writer.offset += guess

  encodeMap(writer, map, encodeValue)

  const length = writer.offset - writer.start - position - guess
  const header = extHeaderSize(length)
  if (header > guess) writer._ensure(header - guess)
  const b = writer.buffer
  const start = writer.start + position
  if (header !== guess) b.copyWithin(start + header, start + guess, start + guess + length)

  if (header === 2) {
    // fixext 1, 2, 4, 8 and 16
    b[start] = length === 1 ? 0xd4 : length === 2 ? 0xd5 : length === 4 ? 0xd6 : length === 8 ? 0xd7 : 0xd8
  } else if (header === 3) {
    b[start] = 0xc7
    b[start + 1] = length
  } else if (header === 4) {
    b[start] = 0xc8
    b[start + 1] = length >>> 8
    b[start + 2] = length
  } else {
    b[start] = 0xc9
    b[start + 1] = length >>> 24
    b[start + 2] = length >>> 16
    b[start + 3] = length >>> 8
    b[start + 4] = length
  }
  b[start + header - 1] = type
  writer.offset = start + header + length
}

function encodeObject (writer, obj, options, encodeValue) {
  // Own enumerable string keys, in the same order a guarded for-in yields them.
  const keys = Object.keys(obj)
  if (options.sortKeys) keys.sort()

  // Write the header for every key up front and encode in a single pass, so
  // each value is read exactly once. Entries holding undefined or a function
  // are skipped; the header is corrected afterwards in that (rare) case. Its
  // position is kept relative to the start of the value, because the writer
  // may move to another buffer in the meantime.
  const length = keys.length
  const headerStart = writer.offset - writer.start
  writeHeader(writer, length, 0x80, 0xde)

  let count = 0
  for (let i = 0; i < length; i++) {
    const key = keys[i]
    const value = obj[key]
    if (value === undefined || typeof value === 'function') continue
    writer.writeString(key, options)
    encodeValue(writer, value)
    count++
  }

  if (count !== length) shrinkMapHeader(writer, writer.start + headerStart, length, count)
}

function headerSize (length) {
  return length < 16 ? 1 : length < 0x10000 ? 3 : 5
}

// Replace the map header at `start`, written for `oldLength` entries, with one
// for `newLength` entries. A smaller count may need a shorter header, in which
// case the already-encoded entries are moved down to stay canonical.
function shrinkMapHeader (writer, start, oldLength, newLength) {
  const shift = headerSize(oldLength) - headerSize(newLength)
  if (shift > 0) {
    writer.buffer.copyWithin(start + headerSize(newLength), start + headerSize(oldLength), writer.offset)
  }
  const end = writer.offset - shift
  writer.offset = start
  writeHeader(writer, newLength, 0x80, 0xde)
  writer.offset = end
}

function writeHeader (writer, length, tag1, tag2) {
  if (length < 16) {
    writer.writeUInt8(tag1 | length)
    return
  }
  if (length < 0x10000) {
    writer.writeUInt8(tag2)
    writer.writeUInt16BE(length)
    return
  }
  writer.writeUInt8(tag2 + 1)
  writer.writeUInt32BE(length)
}

function writeBufferHeader (writer, length) {
  if (length <= 0xff) {
    writer.writeUInt8(0xc4)
    writer.writeUInt8(length)
  } else if (length <= 0xffff) {
    writer.writeUInt8(0xc5)
    writer.writeUInt16BE(length)
  } else {
    writer.writeUInt8(0xc6)
    writer.writeUInt32BE(length)
  }
}

function writeCompatibleBufferHeader (writer, length) {
  if (length <= 0x1f) {
    // fix raw header: 101XXXXX
    writer.writeUInt8(0xa0 | length)
  } else if (length <= 0xffff) {
    // raw 16 header: 0xda, XXXXXXXX, XXXXXXXX
    writer.writeUInt8(0xda)
    writer.writeUInt16BE(length)
  } else {
    // raw 32 header: 0xdb, XXXXXXXX, XXXXXXXX, XXXXXXXX, XXXXXXXX
    writer.writeUInt8(0xdb)
    writer.writeUInt32BE(length)
  }
}

const fround = Math.fround

function writeFloat (writer, obj, forceFloat64) {
  if (forceFloat64 || !fround || !Object.is(fround(obj), obj)) {
    writer.writeUInt8(0xcb)
    writer.writeDoubleBE(obj)
  } else {
    writer.writeUInt8(0xca)
    writer.writeFloatBE(obj)
  }
}

function encodeExt (writer, obj, encodingTypes) {
  for (let i = 0; i < encodingTypes.length; i++) {
    const codec = encodingTypes[i]
    if (!codec.check(obj)) continue

    // Only the first matching codec is consulted.
    const encoded = codec.encode(obj)
    if (!encoded) return false

    const length = binaryLength(encoded)
    if (length === 0) throw new TypeError('extension encoder must return at least one byte')
    if (length - 1 > MAX_UINT32) throw new RangeError('extension data cannot exceed 0xffffffff bytes')
    writeExtHeader(writer, length - 1)
    writer.writeBytes(encoded, length)
    return true
  }

  return false
}

function writeExtHeader (writer, length) {
  if (length === 1) { writer.writeUInt8(0xd4); return }
  if (length === 2) { writer.writeUInt8(0xd5); return }
  if (length === 4) { writer.writeUInt8(0xd6); return }
  if (length === 8) { writer.writeUInt8(0xd7); return }
  if (length === 16) { writer.writeUInt8(0xd8); return }

  if (length < 256) { writer.writeUInt8(0xc7); writer.writeUInt8(length); return }
  if (length < 0x10000) { writer.writeUInt8(0xc8); writer.writeUInt16BE(length); return }
  writer.writeUInt8(0xc9)
  writer.writeUInt32BE(length)
}

function encodeNumber (writer, obj, options) {
  // Non-integers, NaN and the infinities are floats. Number.isInteger avoids
  // the floating-point modulus of an `obj % 1 !== 0` test.
  if (!Number.isInteger(obj)) return writeFloat(writer, obj, options.forceFloat64)
  if (Math.abs(obj) > 9007199254740991) {
    return writeFloat(writer, obj, true)
  }

  if (obj >= 0) {
    if (obj < 128) {
      writer.writeUInt8(obj)
    } else if (obj < 256) {
      writer.writeUInt8(0xcc)
      writer.writeUInt8(obj)
    } else if (obj < 65536) {
      writer.writeUInt8(0xcd)
      writer.writeUInt16BE(obj)
    } else if (obj <= 0xffffffff) {
      writer.writeUInt8(0xce)
      writer.writeUInt32BE(obj)
    } else if (obj <= 9007199254740991) {
      writer.writeUInt8(0xcf)
      write64BitUint(writer, obj)
    }
  } else {
    if (obj >= -32) {
      writer.writeUInt8(0x100 + obj)
    } else if (obj >= -128) {
      writer.writeUInt8(0xd0)
      writer.writeInt8(obj)
    } else if (obj >= -32768) {
      writer.writeUInt8(0xd1)
      writer.writeInt16BE(obj)
    } else if (obj > -214748365) {
      writer.writeUInt8(0xd2)
      writer.writeInt32BE(obj)
    } else if (obj >= -9007199254740991) {
      writer.writeUInt8(0xd3)
      write64BitInt(writer, obj)
    }
  }
}

function write64BitUint (writer, num) {
  const lo = num % 4294967296
  const hi = Math.floor(num / 4294967296)

  writer.writeUInt32BE(hi)
  writer.writeUInt32BE(lo)
}

function write64BitInt (writer, num) {
  const negate = num < 0
  num = Math.abs(num)
  write64BitUint(writer, num)
  if (negate) negate64BitInt(writer)
}

function negate64BitInt (writer) {
  let i = writer.offset

  // Optimization based on the fact that:
  // buffer[i] == 0x00  => (buffer[i] ^ 0xff) + 1 = 0x100 = 0x00 + 1 curry
  while (i-- > writer.offset - 8) {
    if (writer.buffer[i] === 0x00) continue
    writer.buffer[i] = (writer.buffer[i] ^ 0xff) + 1
    break
  }

  while (i-- > writer.offset - 8) {
    writer.buffer[i] = writer.buffer[i] ^ 0xff
  }
}

// Floats are converted through a shared scratch buffer and stored byte by
// byte, which skips the argument validation of Buffer#writeFloatBE and
// Buffer#writeDoubleBE. The index constants give the scratch byte holding each
// significance, so the stores below are big-endian on any host.
const float64 = new Float64Array(1)
const float32 = new Float32Array(float64.buffer)
const floatBytes = new Uint8Array(float64.buffer)
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
const F0 = LITTLE_ENDIAN ? 0 : 3
const F1 = LITTLE_ENDIAN ? 1 : 2
const F2 = LITTLE_ENDIAN ? 2 : 1
const F3 = LITTLE_ENDIAN ? 3 : 0
const D0 = LITTLE_ENDIAN ? 0 : 7
const D1 = LITTLE_ENDIAN ? 1 : 6
const D2 = LITTLE_ENDIAN ? 2 : 5
const D3 = LITTLE_ENDIAN ? 3 : 4
const D4 = LITTLE_ENDIAN ? 4 : 3
const D5 = LITTLE_ENDIAN ? 5 : 2
const D6 = LITTLE_ENDIAN ? 6 : 1
const D7 = LITTLE_ENDIAN ? 7 : 0

// Encoding starts in a slab shared by successive encode() calls, each result
// being a view over the bytes it used. That saves a buffer allocation per call,
// and most of the copies made while a buffer grows. It is what Buffer.allocUnsafe
// does for small buffers, with the same consequences: a result keeps its whole
// slab alive, and its ArrayBuffer cannot be transferred.
//
// A writer takes the slab for itself (`slab` is null meanwhile), so an encode()
// called from an extension encoder gets another one, and gives it back when it
// is done. A slab left behind by an encode() that threw is simply dropped.
const SLAB_SIZE = 8192
// Larger results get a buffer of their own, so that they do not pin a slab.
const SLAB_RESULT_MAX = SLAB_SIZE >>> 2
// A slab with less room than this left is not worth starting a value in.
const SLAB_REMAINDER_MIN = 64
const SHARED_INITIAL_SIZE = 256
let slab = null
let slabOffset = 0

function createSlab () {
  const buffer = Buffer.allocUnsafeSlow(SLAB_SIZE)
  // Transferring the memory of one result would detach all the others.
  markAsUntransferable(buffer.buffer)
  return buffer
}

function createSharedBuffer (size) {
  const buffer = Buffer.allocUnsafeSlow(size)
  // The next encodeShared() call needs this backing store to remain attached.
  markAsUntransferable(buffer.buffer)
  return buffer
}

class Writer {
  // `expectedSize` is the size the result is expected to have when it is
  // known to be too large for the slab, and 0 otherwise.
  constructor (expectedSize, sharedBuffer) {
    if (arguments.length > 1) {
      this.buffer = sharedBuffer === null ? createSharedBuffer(SHARED_INITIAL_SIZE) : sharedBuffer
      this.start = 0
      this.offset = 0
      this.inSlab = false
      this.shared = true
      return
    }
    this.shared = false
    if (expectedSize > 0) {
      // The result would be copied out of the slab anyway. Buffer.allocUnsafe
      // is markedly cheaper than allocUnsafeSlow up to a few kilobytes.
      this.buffer = Buffer.allocUnsafe(expectedSize)
      this.start = 0
      this.offset = 0
      this.inSlab = false
      return
    }
    if (slab === null) {
      slab = createSlab()
      slabOffset = 0
    }
    this.buffer = slab
    // Where this value starts in the buffer, and where the next byte goes.
    this.start = slabOffset
    this.offset = slabOffset
    this.inSlab = true
    slab = null
  }

  _ensure (extra) {
    if (this.offset + extra > this.buffer.length) this._grow(extra)
  }

  _grow (extra) {
    const used = this.offset - this.start
    let next
    if (this.shared) {
      next = createSharedBuffer(Math.max(used * 2, used + extra))
    } else if (this.inSlab && this.start > 0 && used + extra <= SLAB_SIZE) {
      // Start over in a new slab, which most values fit in.
      next = createSlab()
    } else {
      if (this.inSlab) {
        // Nothing of this value stays in the slab, so it can be used again.
        slab = this.buffer
        slabOffset = this.start
        this.inSlab = false
      }
      next = Buffer.allocUnsafeSlow(Math.max(used * 2, used + extra))
    }
    this.buffer.copy(next, 0, this.start, this.offset)
    this.buffer = next
    this.start = 0
    this.offset = used
  }

  writeUInt8 (value) {
    this._ensure(1)
    this.buffer[this.offset++] = value
  }

  writeInt8 (value) {
    this._ensure(1)
    this.buffer[this.offset++] = value
  }

  writeUInt16BE (value) {
    this._ensure(2)
    const b = this.buffer
    const o = this.offset
    b[o] = value >>> 8
    b[o + 1] = value
    this.offset = o + 2
  }

  writeInt16BE (value) {
    this.writeUInt16BE(value)
  }

  writeUInt32BE (value) {
    this._ensure(4)
    const b = this.buffer
    const o = this.offset
    b[o] = value >>> 24
    b[o + 1] = value >>> 16
    b[o + 2] = value >>> 8
    b[o + 3] = value
    this.offset = o + 4
  }

  writeInt32BE (value) {
    this.writeUInt32BE(value)
  }

  writeFloatBE (value) {
    this._ensure(4)
    const b = this.buffer
    const o = this.offset
    float32[0] = value
    b[o] = floatBytes[F3]
    b[o + 1] = floatBytes[F2]
    b[o + 2] = floatBytes[F1]
    b[o + 3] = floatBytes[F0]
    this.offset = o + 4
  }

  writeDoubleBE (value) {
    this._ensure(8)
    const b = this.buffer
    const o = this.offset
    float64[0] = value
    b[o] = floatBytes[D7]
    b[o + 1] = floatBytes[D6]
    b[o + 2] = floatBytes[D5]
    b[o + 3] = floatBytes[D4]
    b[o + 4] = floatBytes[D3]
    b[o + 5] = floatBytes[D2]
    b[o + 6] = floatBytes[D1]
    b[o + 7] = floatBytes[D0]
    this.offset = o + 8
  }

  writeUtf8 (str, len) {
    this._ensure(len)
    // this.buffer is always a real Buffer, so the internal utf8Write fast path
    // is available and avoids the Buffer#write argument-validation wrapper.
    this.buffer.utf8Write(str, this.offset, len)
    this.offset += len
  }

  // Write a UTF-8 string with its length prefix. The prefix precedes the bytes
  // and depends on their count, which is not known until the string has been
  // encoded. Rather than measure first (Buffer.byteLength) and then write, which
  // costs two native calls per string, short strings are written speculatively:
  // the bytes go where they belong for the smallest header their length allows,
  // and are moved up only if multi-byte characters turn out to need a larger
  // one. `this.buffer` is always a real Buffer, so the internal utf8Write fast
  // path (which returns the number of bytes written) is available.
  writeString (str, options) {
    const units = str.length

    if (units < SPECULATIVE_MAX) {
      // Worst case: three bytes per UTF-16 unit plus a three-byte header.
      const max = units * 3
      this._ensure(max + 3)
      const b = this.buffer
      const start = this.offset

      if (units <= ASCII_LOOP_MAX) {
        let o = start + 1
        let i = 0
        for (; i < units; i++) {
          const c = str.charCodeAt(i)
          if (c > 0x7f) break
          b[o++] = c
        }
        if (i === units) {
          b[start] = 0xa0 | units
          this.offset = o
          return
        }
        // Not ASCII: fall through and let utf8Write overwrite those bytes.
      }

      const compat = options.compatibilityMode
      const guess = units < 32 ? 1 : compat ? 3 : 2
      const len = b.utf8Write(str, start + guess, max)
      // `len >= units`, so the header needed is never smaller than the guess.
      const header = len < 32 ? 1 : (len <= 0xff && !compat) ? 2 : 3
      if (header !== guess) b.copyWithin(start + header, start + guess, start + guess + len)

      if (header === 1) {
        b[start] = 0xa0 | len
      } else if (header === 2) {
        b[start] = 0xd9
        b[start + 1] = len
      } else {
        b[start] = 0xda
        b[start + 1] = len >>> 8
        b[start + 2] = len & 0xff
      }
      this.offset = start + header + len
      return
    }

    // Long strings are written speculatively too, but without reserving the
    // worst case up front: room is made for one byte per unit (all a pure ASCII
    // string needs) plus a little slack, and utf8Write is given whatever the
    // buffer has left. It only writes whole characters, the longest of which
    // takes four bytes, so the string was written in full when at least four
    // bytes are left over. Otherwise the buffer is grown to the worst case and
    // the string is written again, which is still cheaper than measuring it
    // with Buffer.byteLength first. finish() trims the result if that left it
    // mostly empty.
    let guess = units <= 0xffff ? 3 : 5
    this._ensure(units + guess + 4)
    let b = this.buffer
    let start = this.offset
    let room = b.length - start - guess
    let len = b.utf8Write(str, start + guess, room)
    if (len + 4 > room) {
      guess = units * 3 <= 0xffff ? 3 : 5
      room = units * 3
      this._ensure(room + guess)
      // The writer may have moved to another buffer.
      b = this.buffer
      start = this.offset
      len = b.utf8Write(str, start + guess, room)
    }

    // `len >= units`, so the header needed is never smaller than the guess.
    const header = len <= 0xffff ? 3 : 5
    if (header !== guess) {
      // A larger header only follows the first attempt (the second one guesses
      // from the worst case), which left at least four bytes free.
      b.copyWithin(start + header, start + guess, start + guess + len)
    }
    if (header === 3) {
      b[start] = 0xda
      b[start + 1] = len >>> 8
      b[start + 2] = len
    } else {
      b[start] = 0xdb
      b[start + 1] = len >>> 24
      b[start + 2] = len >>> 16
      b[start + 3] = len >>> 8
      b[start + 4] = len
    }
    this.offset = start + header + len
  }

  writeBytes (buf, length) {
    if (DynamicBuffer.isDynamicBuffer(buf)) {
      const buffers = getDynamicBuffers.call(buf)
      for (let i = 0; i < buffers.length; i++) {
        this.writeBytes(buffers[i])
      }
      return
    }

    const len = length === undefined ? binaryLength(buf) : length
    if (len === 0) return
    this._ensure(len)
    // Only genuine byte views reach this path.
    this.buffer.set(buf, this.offset)
    this.offset += len
  }

  finishShared () {
    return this.buffer.subarray(0, this.offset)
  }

  finish () {
    const buffer = this.buffer
    const start = this.start
    const end = this.offset

    if (!this.inSlab) {
      if (buffer.length >= TRIM_MIN && end * 2 < buffer.length) {
        // Growth by doubling never leaves the buffer less than half full, so
        // this is a writer that started from a larger previous result or
        // over-reserved for a string. Copying the (comparatively few) used
        // bytes keeps the result from pinning the whole allocation.
        const exact = Buffer.allocUnsafe(end)
        buffer.copy(exact, 0, 0, end)
        return exact
      }
      // A buffer of its own: return a view over the used bytes. Nothing else
      // refers to that buffer, so the view cannot be aliased.
      return buffer.subarray(0, end)
    }

    if (end - start > SLAB_RESULT_MAX) {
      const result = Buffer.allocUnsafeSlow(end - start)
      buffer.copy(result, 0, start, end)
      slab = buffer
      slabOffset = start
      return result
    }

    // The next value starts after this one, on an 8 byte boundary. A full slab
    // is left to the results that are views over it.
    const next = (end + 7) & ~7
    if (SLAB_SIZE - next >= SLAB_REMAINDER_MIN) {
      slab = buffer
      slabOffset = next
    }
    return buffer.subarray(start, end)
  }
}
