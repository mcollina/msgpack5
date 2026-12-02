'use strict'

const Buffer = require('safe-buffer').Buffer
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const { markAsUntransferable } = require('worker_threads')

// Strings up to this many UTF-16 units are copied with a JavaScript loop when
// they are pure ASCII, which is cheaper than crossing into native code.
const ASCII_LOOP_MAX = 16
// Strings shorter than this are written before their byte length is known (see
// Writer#writeString). The cap bounds the worst-case over-reservation, which
// is three bytes per UTF-16 unit.
const SPECULATIVE_MAX = 256

module.exports = function buildEncode (encodingTypes, options) {
  function encode (obj) {
    if (obj === undefined) throw new Error('undefined is not encodable in msgpack!')

    const writer = new Writer()
    encodeValue(writer, obj)
    return writer.finish()
  }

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
      if (obj instanceof Map) return encodeMap(writer, obj, options, encodeValue)

      if (obj instanceof Uint8Array || obj.readUInt32LE) {
        let buf = obj
        if (obj instanceof Uint8Array) {
          buf = Buffer.from(obj)
        }
        // weird hack to support Buffer
        // and Buffer-like objects
        const getBufferHeader = options.compatibilityMode ? writeCompatibleBufferHeader : writeBufferHeader
        getBufferHeader(writer, buf.length)
        writer.writeBytes(buf)
        return
      }

      if (encodeExt(writer, obj, encodingTypes)) return
      return encodeObject(writer, obj, options, encodeValue)
    }

    throw new Error('not implemented yet')
  }
}

function encodeArray (writer, array, encodeValue) {
  writeHeader(writer, array.length, 0x90, 0xdc)

  for (let i = 0; i < array.length; i++) {
    if (!(i in array)) {
      throw new Error('Sparse arrays are not encodable in msgpack')
    }
    encodeValue(writer, array[i])
  }
}

function encodeMap (writer, map, options, encodeValue) {
  const keys = [...map.keys()]

  writeHeader(writer, map.size, 0x80, 0xde)

  if (!options.preferMap) {
    let allString = true
    for (let i = 0; i < keys.length; i++) {
      if (typeof keys[i] !== 'string') {
        allString = false
        break
      }
    }
    if (allString) {
      console.warn('Map with string only keys will be deserialized as an object!')
    }
  }

  for (let i = 0; i < keys.length; i++) {
    encodeValue(writer, keys[i])
    encodeValue(writer, map.get(keys[i]))
  }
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

    writeExtHeader(writer, encoded.length - 1)
    writer.writeBytes(encoded)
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
let slab = null
let slabOffset = 0

function createSlab () {
  const buffer = Buffer.allocUnsafeSlow(SLAB_SIZE)
  // Transferring the memory of one result would detach all the others.
  markAsUntransferable(buffer.buffer)
  return buffer
}

class Writer {
  constructor () {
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
    if (this.inSlab && this.start > 0 && used + extra <= SLAB_SIZE) {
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

    const len = Buffer.byteLength(str)
    if (len <= 0xffff) {
      this._ensure(len + 3)
      const b = this.buffer
      let o = this.offset
      b[o++] = 0xda
      b.writeUInt16BE(len, o)
      o += 2
      b.utf8Write(str, o, len)
      this.offset = o + len
      return
    }
    this._ensure(len + 5)
    const b = this.buffer
    let o = this.offset
    b[o++] = 0xdb
    b.writeUInt32BE(len, o)
    o += 4
    b.utf8Write(str, o, len)
    this.offset = o + len
  }

  writeBytes (buf) {
    if (!buf || buf.length === 0) return

    if (DynamicBuffer.isDynamicBuffer(buf)) {
      const buffers = buf.buffers
      for (let i = 0; i < buffers.length; i++) {
        this.writeBytes(buffers[i])
      }
      return
    }

    const len = buf.length
    this._ensure(len)
    if (Buffer.isBuffer(buf)) {
      buf.copy(this.buffer, this.offset)
    } else {
      // Buffer-like views (e.g. Uint8Array) — copy their bytes in
      Buffer.from(buf.buffer || buf, buf.byteOffset || 0, len).copy(this.buffer, this.offset)
    }
    this.offset += len
  }

  finish () {
    const buffer = this.buffer
    const start = this.start
    const end = this.offset

    // A buffer of its own: return a view over the used bytes. Nothing else
    // refers to that buffer, so the view cannot be aliased.
    if (!this.inSlab) return buffer.subarray(0, end)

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
