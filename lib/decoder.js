'use strict'

const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const IncompleteBufferError = require('./helpers.js').IncompleteBufferError
const toBufferList = require('./helpers.js').toBufferList
const kDecodeAll = require('./helpers.js').kDecodeAll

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
  const maxDepth = options.maxDepth === undefined ? 100 : options.maxDepth
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new TypeError('maxDepth must be a non-negative integer')
  }

  // `value` is a single reusable slot. `tryDecode` writes the decoded value
  // here and returns the number of consumed bytes, so we never allocate a
  // `[value, consumed]` array per value. Each caller must read the slot
  // immediately after the call, before invoking `tryDecode` again.
  const context = { decodingTypes, options, maxDepth, mapExtension: options.mapExtension, decode, value: undefined }
  decode[kDecodeAll] = decodeAll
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
    const length = buf.length
    let offset = 0
    while (offset < length) {
      if (findValueEnd(buf, offset) === -1) break
      const consumed = tryDecode(buf, offset, context, 0, true)
      // Not expected for a complete value; if it ever happens the incremental
      // decoder takes over from here, which is always correct.
      if (consumed === 0) break
      offset += consumed
      onValue(context.value)
    }
    return offset
  }

  function decode (buf, decodeState) {
    // Fast path: a plain Buffer can be read directly with indexed access and
    // the native accessors. Wrapping it in a DynamicBuffer would route every
    // single-byte read through findInitialBuffer()/scratch-buffer indirection,
    // which is several times slower. We only need the DynamicBuffer wrapper
    // (a) for the streaming decodeState path that consumes chunks, and (b) for
    // non-Buffer inputs that must be coerced.
    const fast = Buffer.isBuffer(buf)
    if (fast && !decodeState) {
      if (tryDecode(buf, 0, context, 0, true) === 0) throw new IncompleteBufferError()
      return context.value
    }

    const isDynamic = !fast && DynamicBuffer.isDynamicBuffer(buf)
    if (!isDynamic && !fast) {
      buf = toBufferList(buf)
    }

    let value
    let completed = false
    try {
      if (decodeState) {
        // Streaming: the state machine returns the fully-decoded top value.
        const done = tryDecodeIncremental(buf, decodeState, context)
        if (done) {
          value = done[0]
          completed = true
        }
      } else {
        // Plain Buffers returned above, so this is always a DynamicBuffer.
        const consumed = tryDecode(buf, 0, context, 0, false)
        if (consumed) {
          if (isDynamic) buf.consume(consumed)
          value = context.value
          completed = true
        }
      }
    } catch (err) {
      if (decodeState) decodeState.stack.length = 0
      throw err
    }

    // Handle worst case ASAP and keep code flat. Throwing outside the try keeps
    // the streaming state machine intact on an incomplete frame.
    if (!completed) throw new IncompleteBufferError()

    return value
  }
}

// Return the offset just past the value starting at `offset` in a plain Buffer,
// or -1 if the buffer ends before the value does. Nothing is decoded or
// validated: this only walks the headers, counting the items still expected,
// so it needs no stack and never looks at a payload. Decoding the value is what
// reports malformed input, so the reserved byte counts as a complete value.
function findValueEnd (buf, offset) {
  const bufLength = buf.length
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
      const consumed = tryDecode(buf, 0, context, state.stack.length, false)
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

// Below this many bytes, building an ASCII string in JavaScript is cheaper than
// crossing into the native utf8Slice. Any non-ASCII byte falls back to it.
const SHORT_STRING_MAX = 12
const fromCharCode = String.fromCharCode

function decodeShortString (buf, start, length) {
  const end = start + length
  let offset = start
  let str = ''

  while (offset + 4 <= end) {
    const a = buf[offset]
    const b = buf[offset + 1]
    const c = buf[offset + 2]
    const d = buf[offset + 3]
    if ((a | b | c | d) > 0x7f) return buf.utf8Slice(start, end)
    str += fromCharCode(a, b, c, d)
    offset += 4
  }

  const remaining = end - offset
  if (remaining === 0) return str
  const a = buf[offset]
  if (remaining === 1) {
    return a > 0x7f ? buf.utf8Slice(start, end) : str + fromCharCode(a)
  }
  const b = buf[offset + 1]
  if (remaining === 2) {
    return (a | b) > 0x7f ? buf.utf8Slice(start, end) : str + fromCharCode(a, b)
  }
  const c = buf[offset + 2]
  return (a | b | c) > 0x7f ? buf.utf8Slice(start, end) : str + fromCharCode(a, b, c)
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
// `fast` must be true only when `buf` is a real Buffer: it enables indexed byte
// reads, the key cache, and the internal utf8Slice, none of which exist on
// DynamicBuffer. It is a parameter rather than shared state because extension
// decoders may re-enter decode() with a different kind of buffer.
function tryDecode (buf, initialOffset, context, depth, fast) {
  // Where the readable bytes end: the end of the buffer or, inside a Map
  // extension, the end of its payload.
  let bufLength = buf.length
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

    let first = fast ? buf[offset] : buf.readUInt8(offset)
    let collection = -1
    let length = 0
    // End of the payload when the value is a Map extension, which is opened as
    // a MAP collection below.
    let extEnd = -1

    // Fast path for the usual map entry: a fixstr key, of a map that is still a
    // plain object or of a Map. The key is read and recorded here, without
    // going through the dispatch below and the feed loop, and decoding carries
    // on with the entry's value. This does exactly what the feed loop does for
    // a string key.
    if (fast && frame !== null && frame.kind !== ARRAY && (first & 0xe0) === 0xa0 && (frame.index & 1) === 0) {
      length = first & 0x1f
      const start = offset + 1
      const end = start + length
      // The value needs at least one more byte.
      if (end >= bufLength) return incomplete(exts)
      const key = decodeKey(buf, start, length)
      if (frame.kind === OBJECT) {
        if (frame.order !== null) {
          frame.order.push(key)
        } else if (reordersKeys(key)) {
          frame.order = Object.keys(frame.target)
          frame.order.push(key)
        }
      }
      frame.key = key
      frame.index += 1
      offset = end
      first = buf[offset]
    }

    if (first < 0x80) { // positive fixint
      value = first
      offset += 1
    } else if ((first & 0xe0) === 0xa0) { // fixstr up to 31 bytes
      length = first & 0x1f
      const start = offset + 1
      const end = start + length
      if (end > bufLength) return incomplete(exts)
      if (!fast) {
        value = buf.toString('utf8', start, end)
      } else if (frame !== null && frame.kind === MAP && (frame.index & 1) === 0) {
        value = decodeKey(buf, start, length)
      } else if (length <= SHORT_STRING_MAX) {
        value = decodeShortString(buf, start, length)
      } else {
        value = buf.utf8Slice(start, end)
      }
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
        // ext 8 is read with indexed access on the fast path, like the numbers.
        length = fast && first === 0xc7 ? buf[offset + 1] : readUIntBE(buf, offset + 1, size - 2)
        const type = fast ? (buf[offset + size - 1] << 24) >> 24 : buf.readInt8(offset + size - 1)
        const payload = offset + size
        if (payload + length > bufLength) return incomplete(exts)
        if (type === mapExtension) {
          extEnd = payload + length
          offset = payload
        } else {
          value = decodeExt(buf, payload, type, length, context)
          offset = payload + length
        }
      } else if (fast && first >= 0xca && first <= 0xd2 && first !== 0xcf) {
        // Fixed-width numbers up to 32 bits and both floats, read with indexed
        // byte access instead of the validating Buffer accessors.
        const o = offset + 1
        if (first === 0xcc) {
          value = buf[o]
        } else if (first === 0xcd) {
          value = (buf[o] << 8) | buf[o + 1]
        } else if (first === 0xce) {
          value = ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0
        } else if (first === 0xcb) {
          floatBytes[D7] = buf[o]
          floatBytes[D6] = buf[o + 1]
          floatBytes[D5] = buf[o + 2]
          floatBytes[D4] = buf[o + 3]
          floatBytes[D3] = buf[o + 4]
          floatBytes[D2] = buf[o + 5]
          floatBytes[D1] = buf[o + 6]
          floatBytes[D0] = buf[o + 7]
          value = float64[0]
        } else if (first === 0xca) {
          floatBytes[F3] = buf[o]
          floatBytes[F2] = buf[o + 1]
          floatBytes[F1] = buf[o + 2]
          floatBytes[F0] = buf[o + 3]
          value = float32[0]
        } else if (first === 0xd0) {
          value = (buf[o] << 24) >> 24
        } else if (first === 0xd1) {
          value = ((buf[o] << 24) >> 16) | buf[o + 1]
        } else {
          value = (buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]
        }
        offset += size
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
        const type = fast ? (buf[offset + 1] << 24) >> 24 : buf.readInt8(offset + 1)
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
        value = fast
          ? buf.utf8Slice(payload, payload + length)
          : buf.toString('utf8', payload, payload + length)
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
      const header = offset < extEnd ? (fast ? buf[offset] : buf.readUInt8(offset)) : 0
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
      if (extEnd !== -1 && offset !== extEnd) malformedMapExt()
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
        if (offset !== frame.end) malformedMapExt()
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
  if (exts !== 0) malformedMapExt()
  return 0
}

function malformedMapExt () {
  throw new Error('Map extension payload must be exactly one map')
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

  return decode(toDecode)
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
