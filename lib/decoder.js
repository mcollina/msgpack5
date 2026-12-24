'use strict'

const IncompleteBufferError = require('./helpers.js').IncompleteBufferError
const toBufferList = require('./helpers.js').toBufferList
const kDecodeAll = require('./helpers.js').kDecodeAll
const kDecodeIncremental = require('./helpers.js').kDecodeIncremental
const isDynamicBuffer = require('./helpers.js').isDynamicBuffer
const byteViewLength = require('./binary.js').byteViewLength

// Total size in bytes (tag included) of the fixed part of every tagged type,
// indexed by the tag byte. 0 marks tags that are not in the 0xc4-0xdf range.
const SIZES = new Uint8Array(256)
SIZES[0xc4] = 2
SIZES[0xc5] = 3
SIZES[0xc6] = 5
SIZES[0xc7] = 3
SIZES[0xc8] = 4
SIZES[0xc9] = 6
SIZES[0xca] = 5
SIZES[0xcb] = 9
SIZES[0xcc] = 2
SIZES[0xcd] = 3
SIZES[0xce] = 5
SIZES[0xcf] = 9
SIZES[0xd0] = 2
SIZES[0xd1] = 3
SIZES[0xd2] = 5
SIZES[0xd3] = 9
SIZES[0xd4] = 3
SIZES[0xd5] = 4
SIZES[0xd6] = 6
SIZES[0xd7] = 10
SIZES[0xd8] = 18
SIZES[0xd9] = 2
SIZES[0xda] = 3
SIZES[0xdb] = 5
SIZES[0xdc] = 3
SIZES[0xdd] = 5
SIZES[0xde] = 3
SIZES[0xdf] = 5

// Scratch space for reading floats byte by byte. The index constants give the
// scratch byte holding each significance, so the reads are big-endian on any
// host.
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

// The property name is looked up often while building plain objects, so it is
// hoisted to a module-scope constant instead of a per-map local binding.
const PROTO = '__proto__'

const MALFORMED_MAP_EXT = 'Map extension payload must be exactly one map'

// DynamicBuffer does not expose the variable-length readUIntBE, so read it
// through the fixed-width accessors when possible to avoid a temporary slice.
function readUIntBE (buf, offset, length) {
  if (length === 1) return buf.readUInt8(offset)
  if (length === 2) return buf.readUInt16BE(offset)
  if (length === 4) return buf.readUInt32BE(offset)
  if (length === 3) {
    return (buf.readUInt8(offset) * 0x10000) + (buf.readUInt8(offset + 1) * 0x100) + buf.readUInt8(offset + 2)
  }
  return buf.slice(offset, offset + length).readUIntBE(0, length)
}

module.exports = function buildDecode (decodingTypes, options) {
  // index.js has validated it.
  const maxDepth = options.maxDepth

  // `value` is a single reusable slot. `tryDecode` writes the decoded value
  // here and returns the number of consumed bytes, so we never allocate a
  // `[value, consumed]` array per value. Each caller must read the slot
  // immediately after the call, before invoking `tryDecode` again.
  const context = { decodingTypes, options, maxDepth, mapExtension: options.mapExtension, decode, value: undefined }
  decode[kDecodeAll] = decodeAll
  decode[kDecodeIncremental] = decodeIncremental
  return decode

  // Decode every complete value at the start of a plain Buffer, handing each to
  // `onValue`, and return the number of bytes consumed. This lets the streaming
  // decoder read a chunk in place, on the fast path, instead of going through a
  // DynamicBuffer one scalar at a time.
  //
  // A value is decoded only once it is known to be complete, so nothing is
  // decoded twice (extension decoders included): an incomplete value at the end
  // of the chunk is left untouched for the caller to feed to the incremental
  // decoder.
  function decodeAll (buf, onValue) {
    const length = byteViewLength(buf)
    let offset = 0
    while (offset < length) {
      const end = findValueEnd(buf, offset)
      if (end === -1) break
      const value = decodeBuffer(buf, offset, context)
      offset = end
      onValue(value)
    }
    return offset
  }

  // Internal streaming entry point: `buf` must be a DynamicBuffer whose chunks
  // have already been normalized (lib/streams.js appends only normalized
  // Buffers). This avoids re-running normalization for every buffered value.
  function decodeIncremental (buf, decodeState) {
    let done
    try {
      done = tryDecodeIncremental(buf, decodeState, context)
    } catch (err) {
      // Keep the streaming state machine consistent if decoding fails.
      decodeState.stack.length = 0
      throw err
    }

    // Throwing outside the try keeps the streaming state machine intact on an
    // incomplete frame.
    if (!done) throw new IncompleteBufferError()

    return done[0]
  }

  function decode (buf, decodeState) {
    // Fast path: a plain Buffer can be read directly with indexed access and
    // the native accessors. Wrapping it in a DynamicBuffer would route every
    // single-byte read through findInitialBuffer()/scratch-buffer indirection,
    // which is several times slower. We only need the DynamicBuffer wrapper
    // (a) for the streaming decodeState path that consumes chunks, and (b) for
    // non-Buffer inputs that must be coerced.
    const fast = Buffer.isBuffer(buf)
    if (fast && !decodeState) return decodeBuffer(buf, 0, context)

    if (decodeState) {
      // `decodeState` is an internal argument, but callers can still reach this
      // path through the public decode function. Normalize every input so
      // forged DynamicBuffer chunk metadata cannot reach the streaming parser;
      // the stream itself uses the internal entry point to avoid this work.
      return decodeIncremental(toBufferList(buf), decodeState)
    }

    const isDynamic = !fast && isDynamicBuffer(buf)
    if (!fast) buf = toBufferList(buf)

    // Plain Buffers returned above, so this is always a DynamicBuffer.
    const consumed = tryDecode(buf, 0, context, 0, buf.length)
    if (!consumed) throw new IncompleteBufferError()
    if (isDynamic) buf.consume(consumed)
    return context.value
  }
}

// Return the offset just past the value starting at `offset` in a plain Buffer,
// or -1 if the buffer ends before the value does. Nothing is decoded or
// validated: this only walks the headers, counting the items still expected,
// so it needs no stack and never looks at a payload. Decoding the value is what
// reports malformed input, so the reserved byte counts as a complete value.
function findValueEnd (buf, offset) {
  const bufLength = byteViewLength(buf)
  let remaining = 1

  while (remaining > 0) {
    if (offset >= bufLength) return -1

    const first = buf[offset]
    remaining -= 1

    if (first < 0x80 || first >= 0xe0) { // fixints
      offset += 1
    } else if ((first & 0xe0) === 0xa0) { // fixstr
      offset += 1 + (first & 0x1f)
    } else if ((first & 0xf0) === 0x80) { // fixmap
      remaining += 2 * (first & 0x0f)
      offset += 1
    } else if ((first & 0xf0) === 0x90) { // fixarray
      remaining += first & 0x0f
      offset += 1
    } else {
      const size = SIZES[first]
      if (size === 0) { // nil, booleans, and the reserved byte
        offset += 1
        if (first === 0xc1) return offset
      } else if (offset + size > bufLength) {
        return -1
      } else if (first <= 0xc6) { // bin8/16/32
        offset += size + readUIntBE(buf, offset + 1, size - 1)
      } else if (first <= 0xc9) { // ext8/16/32
        offset += size + readUIntBE(buf, offset + 1, size - 2)
      } else if (first >= 0xd9 && first <= 0xdb) { // str8/16/32
        offset += size + readUIntBE(buf, offset + 1, size - 1)
      } else if (first === 0xdc || first === 0xdd) { // array16/32
        remaining += readUIntBE(buf, offset + 1, size - 1)
        offset += size
      } else if (first === 0xde || first === 0xdf) { // map16/32
        remaining += 2 * readUIntBE(buf, offset + 1, size - 1)
        offset += size
      } else { // floats, integers, fixext
        offset += size
      }
    }
  }

  return offset <= bufLength ? offset : -1
}

function tryDecodeIncremental (buf, state, context) {
  while (buf.length > 0) {
    const container = decodeContainerHeader(buf)
    let value

    if (container === null) return null

    if (container) {
      const depth = state.stack.length + 1
      if (depth > context.maxDepth) {
        throw new Error('Maximum decode depth exceeded')
      }
      checkCollectionLength(
        container.type,
        container.length,
        container.type === 'map' ? context.options.maxMapLength : context.options.maxArrayLength
      )

      buf.consume(container.headerLength)

      const itemCount = container.type === 'map'
        ? 2 * container.length
        : container.length

      if (itemCount > 0) {
        state.stack.push({
          type: container.type,
          length: container.length,
          itemCount,
          result: []
        })
        continue
      }

      value = container.type === 'map'
        ? buildMap([], 0, context)
        : []
    } else {
      // The streaming buffer is always a DynamicBuffer, never a plain Buffer.
      const consumed = tryDecode(buf, 0, context, state.stack.length, buf.length)
      if (!consumed) return null

      buf.consume(consumed)
      value = context.value
    }

    const completed = completeIncrementalValue(state, value, context)
    if (completed) return completed
  }

  return null
}

function completeIncrementalValue (state, value, context) {
  while (state.stack.length > 0) {
    const frame = state.stack[state.stack.length - 1]
    frame.result.push(value)

    if (frame.result.length < frame.itemCount) return null

    state.stack.pop()
    value = frame.type === 'map'
      ? buildMap(frame.result, frame.length, context)
      : frame.result
  }

  return [value]
}

function decodeContainerHeader (buf) {
  const first = buf.readUInt8(0)

  if ((first & 0xf0) === 0x80) {
    return { type: 'map', length: first & 0x0f, headerLength: 1 }
  }
  if ((first & 0xf0) === 0x90) {
    return { type: 'array', length: first & 0x0f, headerLength: 1 }
  }

  let headerLength
  if (first === 0xdc || first === 0xde) headerLength = 3
  if (first === 0xdd || first === 0xdf) headerLength = 5
  if (!headerLength) return false
  if (buf.length < headerLength) return null

  return {
    type: first === 0xdc || first === 0xdd ? 'array' : 'map',
    length: readUIntBE(buf, 1, headerLength - 1),
    headerLength
  }
}

function checkCollectionLength (type, length, maxLength) {
  if (maxLength !== undefined && length > maxLength) {
    throw new RangeError(type + ' length ' + length + ' exceeds configured limit of ' + maxLength)
  }
}

// `allString` may be omitted to fall back to scanning the keys (the streaming
// path reuses this for the empty-map shortcut and when frames complete).
function buildMap (result, length, context, allString) {
  if (allString === undefined) {
    allString = !context.options.preferMap
    if (allString) {
      for (let i = 0; i < 2 * length; i += 2) {
        if (typeof result[i] !== 'string') {
          allString = false
          break
        }
      }
    }
  }

  if (allString) {
    const object = {}
    for (let i = 0; i < 2 * length; i += 2) {
      const key = result[i]
      const val = result[i + 1]

      if (key === PROTO) {
        if (context.options.protoAction === 'error') {
          throw new SyntaxError('Object contains forbidden prototype property')
        }

        if (context.options.protoAction === 'remove') {
          continue
        }
      }

      object[key] = val
    }
    return object
  } else {
    const mapping = new Map()
    for (let i = 0; i < 2 * length; i += 2) {
      mapping.set(result[i], result[i + 1])
    }
    return mapping
  }
}

// Frame kinds for the open collections tracked by tryDecode().
const ARRAY = 0
const OBJECT = 1 // a map being built as a plain object (string keys so far)
const MAP = 2 // a map being built as a Map

// Map keys repeat heavily in real payloads, so short keys are looked up in a
// direct-mapped cache keyed by their raw bytes instead of being decoded each
// time. A hit skips the native utf8Slice call and hands back a string V8 has
// already internalized, which also makes the following property store cheaper.
// Each slot holds the key length followed by up to 31 key bytes (fixstr max).
// A colliding key simply replaces the slot, so the worst case is a cache miss.
const KEY_CACHE_SLOTS = 4096
const KEY_CACHE_SHIFT = 5
let keyCacheBytes = null
let keyCacheStrings = null

function decodeKey (buf, start, length) {
  if (keyCacheBytes === null) {
    keyCacheBytes = new Uint8Array(KEY_CACHE_SLOTS << KEY_CACHE_SHIFT)
    keyCacheStrings = new Array(KEY_CACHE_SLOTS).fill(undefined)
  }

  let hash = length
  for (let i = 0; i < length; i++) {
    hash = (Math.imul(hash, 31) + buf[start + i]) | 0
  }
  const slot = (hash ^ (hash >>> 12)) & (KEY_CACHE_SLOTS - 1)
  const base = slot << KEY_CACHE_SHIFT
  const bytes = keyCacheBytes

  const cached = keyCacheStrings[slot]
  if (cached !== undefined && bytes[base] === length) {
    let i = 0
    while (i < length && bytes[base + 1 + i] === buf[start + i]) i++
    if (i === length) return cached
  }

  const key = buf.utf8Slice(start, start + length)
  bytes[base] = length
  for (let i = 0; i < length; i++) bytes[base + 1 + i] = buf[start + i]
  keyCacheStrings[slot] = key
  return key
}

// Up to this many bytes, building an ASCII string in JavaScript is cheaper than
// crossing into the native utf8Slice. Any non-ASCII byte falls back to it.
const SHORT_STRING_MAX = 24
const fromCharCode = String.fromCharCode

// A single String.fromCharCode call builds the string in one go, where a loop
// would concatenate it piece by piece, so there is one call for each length.
function decodeShortString (buf, start, length) {
  if (length === 0) return ''
  const c0 = buf[start]
  let bits = c0
  if (length === 1) return bits < 0x80 ? fromCharCode(c0) : buf.utf8Slice(start, start + length)
  const c1 = buf[start + 1]
  bits |= c1
  if (length === 2) return bits < 0x80 ? fromCharCode(c0, c1) : buf.utf8Slice(start, start + length)
  const c2 = buf[start + 2]
  bits |= c2
  if (length === 3) return bits < 0x80 ? fromCharCode(c0, c1, c2) : buf.utf8Slice(start, start + length)
  const c3 = buf[start + 3]
  bits |= c3
  if (length === 4) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3) : buf.utf8Slice(start, start + length)
  const c4 = buf[start + 4]
  bits |= c4
  if (length === 5) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4) : buf.utf8Slice(start, start + length)
  const c5 = buf[start + 5]
  bits |= c5
  if (length === 6) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5) : buf.utf8Slice(start, start + length)
  const c6 = buf[start + 6]
  bits |= c6
  if (length === 7) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6) : buf.utf8Slice(start, start + length)
  const c7 = buf[start + 7]
  bits |= c7
  if (length === 8) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7) : buf.utf8Slice(start, start + length)
  const c8 = buf[start + 8]
  bits |= c8
  if (length === 9) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8) : buf.utf8Slice(start, start + length)
  const c9 = buf[start + 9]
  bits |= c9
  if (length === 10) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9) : buf.utf8Slice(start, start + length)
  const c10 = buf[start + 10]
  bits |= c10
  if (length === 11) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10) : buf.utf8Slice(start, start + length)
  const c11 = buf[start + 11]
  bits |= c11
  if (length === 12) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11) : buf.utf8Slice(start, start + length)
  const c12 = buf[start + 12]
  bits |= c12
  if (length === 13) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12) : buf.utf8Slice(start, start + length)
  const c13 = buf[start + 13]
  bits |= c13
  if (length === 14) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13) : buf.utf8Slice(start, start + length)
  const c14 = buf[start + 14]
  bits |= c14
  if (length === 15) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14) : buf.utf8Slice(start, start + length)
  const c15 = buf[start + 15]
  bits |= c15
  if (length === 16) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15) : buf.utf8Slice(start, start + length)
  const c16 = buf[start + 16]
  bits |= c16
  if (length === 17) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16) : buf.utf8Slice(start, start + length)
  const c17 = buf[start + 17]
  bits |= c17
  if (length === 18) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17) : buf.utf8Slice(start, start + length)
  const c18 = buf[start + 18]
  bits |= c18
  if (length === 19) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18) : buf.utf8Slice(start, start + length)
  const c19 = buf[start + 19]
  bits |= c19
  if (length === 20) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19) : buf.utf8Slice(start, start + length)
  const c20 = buf[start + 20]
  bits |= c20
  if (length === 21) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20) : buf.utf8Slice(start, start + length)
  const c21 = buf[start + 21]
  bits |= c21
  if (length === 22) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21) : buf.utf8Slice(start, start + length)
  const c22 = buf[start + 22]
  bits |= c22
  if (length === 23) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21, c22) : buf.utf8Slice(start, start + length)
  const c23 = buf[start + 23]
  bits |= c23
  if (length === 24) return bits < 0x80 ? fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21, c22, c23) : buf.utf8Slice(start, start + length)
  return buf.utf8Slice(start, start + length)
}

// A plain object lists integer-like keys first and `__proto__` is kept apart
// from it, so once such a key shows up the object's own key order no longer
// matches the wire. Map frames then record the wire order in `frame.order`, in
// case a later non-string key turns the object into a Map. Any key starting
// with a digit is treated as integer-like, which is a cheap superset.
function reordersKeys (key) {
  const first = key.charCodeAt(0)
  return (first >= 0x30 && first <= 0x39) || key === PROTO
}

// Recursive decoder for plain Buffers: the hot path of decode(). It reads from
// module-level state, so that a value costs one call and no bookkeeping.
// decodeBuffer() saves and restores that state around each run, because
// extension decoders may re-enter decode(), possibly on another instance.
//
// Collections nested deeper than RECURSION_MAX are handed to the iterative
// tryDecode(), so that the depth of the JavaScript stack stays bounded whatever
// `maxDepth` is set to. Everything here must behave exactly like tryDecode().
//
// `end` is where the readable bytes end: the end of the buffer or, inside a
// Map extension, the end of its payload. `exts` counts the open Map
// extensions: their payload is entirely in the buffer, so running out of bytes
// inside one is malformed input, not an incomplete one (see incompleteError).
const RECURSION_MAX = 128
let src = null
let pos = 0
let end = 0
let exts = 0
let ctx = null

function decodeBuffer (buf, offset, context) {
  const prevSrc = src
  const prevPos = pos
  const prevEnd = end
  const prevExts = exts
  const prevCtx = ctx
  src = buf
  pos = offset
  end = byteViewLength(buf)
  exts = 0
  ctx = context
  try {
    return read(0)
  } finally {
    src = prevSrc
    pos = prevPos
    end = prevEnd
    exts = prevExts
    ctx = prevCtx
  }
}

// Decode the value at `pos`, which has `depth` open collections around it.
function read (depth) {
  const buf = src
  const offset = pos
  if (offset >= end) throw incompleteError()

  const first = buf[offset]

  if (first < 0x80) { // positive fixint
    pos = offset + 1
    return first
  }
  if (first < 0x90) return readMap(first & 0x0f, 1, depth) // fixmap
  if (first < 0xa0) return readArray(first & 0x0f, 1, depth) // fixarray
  if (first < 0xc0) { // fixstr up to 31 bytes
    const length = first & 0x1f
    const start = offset + 1
    const stop = start + length
    if (stop > end) throw incompleteError()
    pos = stop
    return length <= SHORT_STRING_MAX ? decodeShortString(buf, start, length) : buf.utf8Slice(start, stop)
  }
  if (first >= 0xe0) { // 5 bits negative ints
    pos = offset + 1
    return first - 0x100
  }

  const size = SIZES[first]
  if (size === 0) {
    pos = offset + 1
    if (first === 0xc0) return null
    if (first === 0xc2) return false
    if (first === 0xc3) return true
    throw new Error('0xc1 is a reserved MessagePack byte')
  }
  if (offset + size > end) throw incompleteError()

  const o = offset + 1
  switch (first) {
    case 0xc4: // bin8
      return readBin(o + 1, buf[o])
    case 0xc5: // bin16
      return readBin(o + 2, (buf[o] << 8) | buf[o + 1])
    case 0xc6: // bin32
      return readBin(o + 4, ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0)
    case 0xc7: // ext8
      return readExt(o + 2, (buf[o + 1] << 24) >> 24, buf[o], depth)
    case 0xc8: // ext16
      return readExt(o + 3, (buf[o + 2] << 24) >> 24, (buf[o] << 8) | buf[o + 1], depth)
    case 0xc9: // ext32
      return readExt(o + 5, (buf[o + 4] << 24) >> 24, ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0, depth)
    case 0xca: // float32
      floatBytes[F3] = buf[o]
      floatBytes[F2] = buf[o + 1]
      floatBytes[F1] = buf[o + 2]
      floatBytes[F0] = buf[o + 3]
      pos = o + 4
      return float32[0]
    case 0xcb: // float64
      floatBytes[D7] = buf[o]
      floatBytes[D6] = buf[o + 1]
      floatBytes[D5] = buf[o + 2]
      floatBytes[D4] = buf[o + 3]
      floatBytes[D3] = buf[o + 4]
      floatBytes[D2] = buf[o + 5]
      floatBytes[D1] = buf[o + 6]
      floatBytes[D0] = buf[o + 7]
      pos = o + 8
      return float64[0]
    case 0xcc: // uint8
      pos = o + 1
      return buf[o]
    case 0xcd: // uint16
      pos = o + 2
      return (buf[o] << 8) | buf[o + 1]
    case 0xce: // uint32
      pos = o + 4
      return ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0
    case 0xcf: // uint64
      pos = o + 8
      return decodeUnsignedInt(buf, o, 8)
    case 0xd0: // int8
      pos = o + 1
      return (buf[o] << 24) >> 24
    case 0xd1: // int16
      pos = o + 2
      return ((buf[o] << 24) >> 16) | buf[o + 1]
    case 0xd2: // int32
      pos = o + 4
      return (buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]
    case 0xd3: // int64
      pos = o + 8
      return readInt64BE(buf, o)
    case 0xd9: // str8
      return readString(o + 1, buf[o])
    case 0xda: // str16
      return readString(o + 2, (buf[o] << 8) | buf[o + 1])
    case 0xdb: // str32
      return readString(o + 4, ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0)
    case 0xdc: // array16
      return readArray((buf[o] << 8) | buf[o + 1], 3, depth)
    case 0xdd: // array32
      return readArray(((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0, 5, depth)
    case 0xde: // map16
      return readMap((buf[o] << 8) | buf[o + 1], 3, depth)
    case 0xdf: // map32
      return readMap(((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0, 5, depth)
    default: // fixext1/2/4/8/16
      return readExt(o + 1, (buf[o] << 24) >> 24, size - 2, depth)
  }
}

function readString (start, length) {
  const stop = start + length
  if (stop > end) throw incompleteError()
  pos = stop
  return src.utf8Slice(start, stop)
}

function readBin (start, length) {
  const stop = start + length
  if (stop > end) throw incompleteError()
  pos = stop
  return src.subarray(start, stop)
}

// Out of bytes: the value is incomplete, unless that happened inside a Map
// extension, whose payload was known to be complete.
function incompleteError () {
  return exts === 0 ? new IncompleteBufferError() : new Error(MALFORMED_MAP_EXT)
}

function readExt (start, type, length, depth) {
  const stop = start + length
  if (stop > end) throw incompleteError()
  if (type === ctx.mapExtension) return readMapExt(start, stop, depth)
  // The extension decoder may re-enter decode(), which restores this state.
  const value = decodeExt(src, start, type, length, ctx)
  pos = stop
  return value
}

// Decode the payload of a Map extension (the `mapExtension` option), which is
// a single map, into a Map whatever its keys are. `pos` is still at the start
// of the extension. Nothing past the end of the payload is read, and the map
// must end exactly there.
function readMapExt (start, stop, depth) {
  if (depth >= RECURSION_MAX) return readDeep(depth)

  const buf = src
  const header = start < stop ? buf[start] : 0
  let length
  let offset
  if ((header & 0xf0) === 0x80) {
    length = header & 0x0f
    offset = start + 1
  } else if (header === 0xde && start + 3 <= stop) {
    length = (buf[start + 1] << 8) | buf[start + 2]
    offset = start + 3
  } else if (header === 0xdf && start + 5 <= stop) {
    length = ((buf[start + 1] << 24) | (buf[start + 2] << 16) | (buf[start + 3] << 8) | buf[start + 4]) >>> 0
    offset = start + 5
  } else {
    throw new Error('Map extension payload must be a map')
  }

  if (depth + 1 > ctx.maxDepth) throw new Error('Maximum decode depth exceeded')
  checkCollectionLength('map', length, ctx.options.maxMapLength)

  // decodeBuffer() restores this state if anything below throws.
  const outerEnd = end
  pos = offset
  end = stop
  exts += 1
  const map = readMapEntries(new Map(), 0, length, depth)
  if (pos !== stop) throw new Error(MALFORMED_MAP_EXT)
  end = outerEnd
  exts -= 1
  return map
}

// Decode the collection at `pos` with the iterative decoder.
function readDeep (depth) {
  const context = ctx
  const consumed = tryDecode(src, pos, context, depth, end)
  if (consumed === 0) throw incompleteError()
  pos += consumed
  return context.value
}

function readArray (length, header, depth) {
  if (depth >= RECURSION_MAX) return readDeep(depth)
  if (depth + 1 > ctx.maxDepth) throw new Error('Maximum decode depth exceeded')
  checkCollectionLength('array', length, ctx.options.maxArrayLength)
  pos += header

  const array = []
  for (let i = 0; i < length; i++) array.push(read(depth + 1))
  return array
}

// Decode a map key. Short string keys go through the key cache.
function readKey (depth) {
  const buf = src
  const offset = pos
  if (offset >= end) throw incompleteError()

  const first = buf[offset]
  if ((first & 0xe0) !== 0xa0) return read(depth)

  const length = first & 0x1f
  const start = offset + 1
  const stop = start + length
  if (stop > end) throw incompleteError()
  pos = stop
  return decodeKey(buf, start, length)
}

// A map is built directly as a plain object, with `__proto__` entries set
// aside until the end, and becomes a Map on its first non-string key.
function readMap (length, header, depth) {
  if (depth >= RECURSION_MAX) return readDeep(depth)
  if (depth + 1 > ctx.maxDepth) throw new Error('Maximum decode depth exceeded')
  checkCollectionLength('map', length, ctx.options.maxMapLength)
  pos += header

  if (ctx.options.preferMap) return readMapEntries(new Map(), 0, length, depth)

  const object = {}
  let protoValues = null
  // The wire order of the keys, tracked once it differs from the object's own.
  let order = null

  for (let i = 0; i < length; i++) {
    const key = readKey(depth + 1)

    if (typeof key !== 'string') {
      // A Map keeps the order the keys had on the wire.
      const keys = order === null ? Object.keys(object) : order
      const map = new Map()
      for (let j = 0; j < keys.length; j++) {
        const k = keys[j]
        map.set(k, k === PROTO ? protoValues[protoValues.length - 1] : object[k])
      }
      map.set(key, read(depth + 1))
      return readMapEntries(map, i + 1, length, depth)
    }

    if (order !== null) {
      order.push(key)
    } else if (reordersKeys(key)) {
      order = Object.keys(object)
      order.push(key)
    }

    const value = read(depth + 1)
    if (key === PROTO) {
      if (protoValues === null) protoValues = []
      protoValues.push(value)
    } else {
      object[key] = value
    }
  }

  if (protoValues !== null) {
    const protoAction = ctx.options.protoAction
    for (let i = 0; i < protoValues.length; i++) {
      if (protoAction === 'error') throw new SyntaxError('Object contains forbidden prototype property')
      if (protoAction === 'remove') continue
      object[PROTO] = protoValues[i]
    }
  }

  return object
}

function readMapEntries (map, index, length, depth) {
  for (; index < length; index++) {
    const key = readKey(depth + 1)
    map.set(key, read(depth + 1))
  }
  return map
}

// Iterative, non-recursive decode of a single value starting at `initialOffset`.
// Nested arrays and maps are handled with explicit frames instead of recursion,
// which removes per-value function-call overhead on the hot path and the deep
// call stack for nested data. `frame` is the innermost open collection and
// `stack` holds its ancestors (allocated lazily, on the first nested
// collection). Every frame has the same shape so the feed loop stays
// monomorphic: array frames push into `target`; map frames build `target`
// directly as a plain object (deferring `__proto__` to `protoValues`) and
// switch to a Map, in wire order, on the first non-string key. With
// `preferMap` they build a Map from the start.
//
// A Map extension (the `mapExtension` option) is not handed to an extension
// decoder: its payload is a map, which is opened as a MAP frame like any other
// collection, so nested Maps cost no recursion and count toward `maxDepth`.
// While such a frame is open `bufLength` is the end of its payload, and the
// frame must close exactly there.
//
// `buf` is a DynamicBuffer, or a plain Buffer when called from readDeep(), so
// only the accessors both of them have are used. `bufLength` is where the
// readable bytes end: the length of `buf`, or less when readDeep() is inside a
// Map extension.
function tryDecode (buf, initialOffset, context, depth, bufLength) {
  if (bufLength <= initialOffset) return 0

  const maxDepth = context.maxDepth
  const maxArrayLength = context.options.maxArrayLength
  const maxMapLength = context.options.maxMapLength
  const preferMap = context.options.preferMap
  const protoAction = context.options.protoAction
  const mapExtension = context.mapExtension

  let offset = initialOffset
  let stack = null
  let frame = null
  let open = 0
  // Number of open Map extensions. Their payload is entirely in the buffer, so
  // running out of bytes inside one is malformed input, not an incomplete one.
  let exts = 0
  let value

  while (true) {
    if (offset >= bufLength) return incomplete(exts)

    const first = buf.readUInt8(offset)
    let collection = -1
    let length = 0
    // End of the payload when the value is a Map extension, which is opened as
    // a MAP collection below.
    let extEnd = -1

    if (first < 0x80) { // positive fixint
      value = first
      offset += 1
    } else if ((first & 0xe0) === 0xa0) { // fixstr up to 31 bytes
      length = first & 0x1f
      const start = offset + 1
      const end = start + length
      if (end > bufLength) return incomplete(exts)
      value = buf.toString('utf8', start, end)
      offset = end
    } else if (first === 0xc0) {
      value = null
      offset += 1
    } else if (first === 0xc2) {
      value = false
      offset += 1
    } else if (first === 0xc3) {
      value = true
      offset += 1
    } else if (first === 0xc1) {
      throw new Error('0xc1 is a reserved MessagePack byte')
    } else if ((first & 0xf0) === 0x80) { // fixmap
      collection = OBJECT
      length = first & 0x0f
      offset += 1
    } else if ((first & 0xf0) === 0x90) { // fixarray
      collection = ARRAY
      length = first & 0x0f
      offset += 1
    } else {
      const size = SIZES[first]
      if (size === 0) {
        if (first >= 0xe0) {
          value = first - 0x100 // 5 bits negative ints
          offset += 1
        } else {
          throw new Error('not implemented yet')
        }
      } else if (bufLength < offset + size) {
        return incomplete(exts)
      } else if (first >= 0xc4 && first <= 0xc6) { // bin8/16/32
        length = readUIntBE(buf, offset + 1, size - 1)
        const payload = offset + size
        if (payload + length > bufLength) return incomplete(exts)
        value = buf.slice(payload, payload + length)
        offset = payload + length
      } else if (first >= 0xc7 && first <= 0xc9) { // ext8/16/32
        length = readUIntBE(buf, offset + 1, size - 2)
        const type = buf.readInt8(offset + size - 1)
        const payload = offset + size
        if (payload + length > bufLength) return incomplete(exts)
        if (type === mapExtension) {
          extEnd = payload + length
          offset = payload
        } else {
          value = decodeExt(buf, payload, type, length, context)
          offset = payload + length
        }
      } else if (first >= 0xca && first <= 0xcb) { // float32/64
        value = decodeFloat(buf, offset + 1, size - 1)
        offset += size
      } else if (first >= 0xcc && first <= 0xcf) { // uint8/16/32/64
        value = decodeUnsignedInt(buf, offset + 1, size - 1)
        offset += size
      } else if (first >= 0xd0 && first <= 0xd3) { // int8/16/32/64
        value = decodeSigned(buf, offset + 1, size - 1)
        offset += size
      } else if (first >= 0xd4 && first <= 0xd8) { // fixext1/2/4/8/16
        const type = buf.readInt8(offset + 1)
        if (type === mapExtension) {
          extEnd = offset + size
          offset += 2
        } else {
          value = decodeExt(buf, offset + 2, type, size - 2, context)
          offset += size
        }
      } else if (first >= 0xd9 && first <= 0xdb) { // str8/16/32
        length = readUIntBE(buf, offset + 1, size - 1)
        const payload = offset + size
        if (payload + length > bufLength) return incomplete(exts)
        value = buf.toString('utf8', payload, payload + length)
        offset = payload + length
      } else if (first >= 0xdc && first <= 0xdd) { // array16/32
        collection = ARRAY
        length = readUIntBE(buf, offset + 1, size - 1)
        offset += size
      } else if (first >= 0xde && first <= 0xdf) { // map16/32
        collection = OBJECT
        length = readUIntBE(buf, offset + 1, size - 1)
        offset += size
      } else {
        throw new Error('not implemented yet')
      }
    }

    if (extEnd !== -1) {
      // The payload of a Map extension is a single map. Read its header here
      // and decode its entries like those of any other map, but into a Map
      // whatever the keys are, and without reading past the payload.
      const header = offset < extEnd ? buf.readUInt8(offset) : 0
      if ((header & 0xf0) === 0x80) {
        length = header & 0x0f
        offset += 1
      } else if (header === 0xde && offset + 3 <= extEnd) {
        length = readUIntBE(buf, offset + 1, 2)
        offset += 3
      } else if (header === 0xdf && offset + 5 <= extEnd) {
        length = readUIntBE(buf, offset + 1, 4)
        offset += 5
      } else {
        throw new Error('Map extension payload must be a map')
      }
      collection = MAP
    }

    if (collection !== -1) {
      if (depth + open + 1 > maxDepth) throw new Error('Maximum decode depth exceeded')

      if (collection === ARRAY) {
        checkCollectionLength('array', length, maxArrayLength)
        value = []
      } else {
        checkCollectionLength('map', length, maxMapLength)
        if (collection === MAP) {
          value = new Map()
        } else if (preferMap) {
          collection = MAP
          value = new Map()
        } else {
          value = {}
        }
      }

      if (length > 0) {
        // Open the collection; its children are decoded by the next iterations.
        if (frame !== null) {
          if (stack === null) stack = []
          stack.push(frame)
        }
        frame = {
          kind: collection,
          index: 0,
          expected: collection === ARRAY ? length : 2 * length,
          target: value,
          key: undefined,
          protoValues: null,
          order: null,
          // For a Map extension: where its payload ends, and the limit to
          // restore once it is closed.
          end: extEnd,
          limit: bufLength
        }
        open += 1
        if (extEnd !== -1) {
          bufLength = extEnd
          exts += 1
        }
        continue
      }
      // An empty collection is complete: feed it to its parent like a scalar.
      if (extEnd !== -1 && offset !== extEnd) throw new Error(MALFORMED_MAP_EXT)
    }

    // A value was produced (scalar or empty collection). Feed it into the open
    // collections, closing any frame that is now full and re-feeding its
    // resulting collection to its parent.
    while (frame !== null) {
      if (frame.kind === ARRAY) {
        frame.target.push(value)
        frame.index += 1
      } else {
        const index = frame.index
        frame.index = index + 1

        if ((index & 1) === 0) {
          // Key position. The first non-string key converts the plain object
          // built so far into a Map.
          if (frame.kind === OBJECT) {
            if (typeof value !== 'string') {
              // A Map keeps the order the keys had on the wire. That is the
              // plain object's own key order unless `order` says otherwise.
              const object = frame.target
              const protoValues = frame.protoValues
              const keys = frame.order === null ? Object.keys(object) : frame.order
              const map = new Map()
              for (let j = 0; j < keys.length; j++) {
                const key = keys[j]
                map.set(key, key === PROTO ? protoValues[protoValues.length - 1] : object[key])
              }
              frame.kind = MAP
              frame.target = map
              frame.protoValues = null
              frame.order = null
            } else if (frame.order !== null) {
              frame.order.push(value)
            } else if (reordersKeys(value)) {
              frame.order = Object.keys(frame.target)
              frame.order.push(value)
            }
          }
          frame.key = value
          break
        }

        if (frame.kind === MAP) {
          frame.target.set(frame.key, value)
        } else if (frame.key === PROTO) {
          if (frame.protoValues === null) frame.protoValues = []
          frame.protoValues.push(value)
        } else {
          frame.target[frame.key] = value
        }
      }

      if (frame.index < frame.expected) break

      if (frame.protoValues !== null) {
        for (let i = 0; i < frame.protoValues.length; i++) {
          if (protoAction === 'error') throw new SyntaxError('Object contains forbidden prototype property')
          if (protoAction === 'remove') continue
          frame.target[PROTO] = frame.protoValues[i]
        }
      }

      if (frame.end !== -1) {
        if (offset !== frame.end) throw new Error(MALFORMED_MAP_EXT)
        bufLength = frame.limit
        exts -= 1
      }

      value = frame.target
      open -= 1
      frame = open > 0 ? stack.pop() : null
    }

    if (frame === null) {
      context.value = value
      return offset - initialOffset
    }
  }
}

// Out of bytes: the value is incomplete, unless that happened inside a Map
// extension, whose payload was known to be complete.
function incomplete (exts) {
  if (exts !== 0) throw new Error(MALFORMED_MAP_EXT)
  return 0
}

function decodeSigned (buf, offset, size) {
  if (size === 1) return buf.readInt8(offset)
  if (size === 2) return buf.readInt16BE(offset)
  if (size === 4) return buf.readInt32BE(offset)
  if (size === 8) return readInt64BE(buf, offset)
}

function decodeExt (buf, offset, type, size, context) {
  const toDecode = buf.slice(offset, offset + size)

  const decode = context.decodingTypes.get(type)
  if (!decode) throw new Error('unable to find ext type ' + type)

  try {
    return decode(toDecode)
  } catch (err) {
    // The whole payload is already present. If the registered decoder runs out
    // of bytes inside it (for example because it calls decode() on the
    // payload), more input cannot help: report a malformed value rather than
    // letting the stream retry the extension for every later chunk.
    if (err instanceof IncompleteBufferError) {
      throw new Error('Malformed extension payload')
    }
    throw err
  }
}

function decodeUnsignedInt (buf, offset, size) {
  if (size === 1) return buf.readUInt8(offset)
  if (size === 2) return buf.readUInt16BE(offset)
  if (size === 4) return buf.readUInt32BE(offset)
  const maxOffset = offset + size
  let result = 0
  while (offset < maxOffset) { result += buf.readUInt8(offset++) * Math.pow(256, maxOffset - offset) }
  return result
}

function decodeFloat (buf, offset, size) {
  if (size === 4) return buf.readFloatBE(offset)
  if (size === 8) return buf.readDoubleBE(offset)
}

function readInt64BE (buf, offset) {
  const negate = (buf.readUInt8(offset) & 0x80) === 0x80
  let hi = buf.readUInt32BE(offset + 0)
  let lo = buf.readUInt32BE(offset + 4)

  if (negate) {
    lo = (~lo + 1) >>> 0
    hi = (~hi + (lo === 0 ? 1 : 0)) >>> 0
  }

  return (hi * 4294967296 + lo) * (negate ? -1 : +1)
}
