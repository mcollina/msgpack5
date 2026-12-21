'use strict'

const Transform = require('readable-stream').Transform
const inherits = require('inherits')
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const kDecodeAll = require('./helpers.js').kDecodeAll
const kDecodeIncremental = require('./helpers.js').kDecodeIncremental
const toBuffer = require('./helpers.js').toBuffer
const normalizeDynamicBuffer = require('./helpers.js').normalizeDynamicBuffer
const isDynamicBuffer = require('./helpers.js').isDynamicBuffer

function Base (opts) {
  opts = opts || {}

  opts.objectMode = true
  opts.highWaterMark = 16

  Transform.call(this, opts)

  this._msgpack = opts.msgpack
}

inherits(Base, Transform)

function Encoder (opts) {
  if (!(this instanceof Encoder)) {
    opts = opts || {}
    opts.msgpack = this
    return new Encoder(opts)
  }

  Base.call(this, opts)
  this._wrap = ('wrap' in opts) && opts.wrap
}

inherits(Encoder, Base)

Encoder.prototype._transform = function (obj, enc, done) {
  let buf = null

  try {
    buf = this._msgpack.encode(this._wrap ? obj.value : obj).slice(0)
  } catch (err) {
    this.emit('error', err)
    return done()
  }

  this.push(buf)
  done()
}

function Decoder (opts) {
  if (!(this instanceof Decoder)) {
    opts = opts || {}
    opts.msgpack = this
    return new Decoder(opts)
  }

  Base.call(this, opts)

  this._chunks = new DynamicBuffer()
  this._decodeState = { stack: [] }
  this._wrap = ('wrap' in opts) && opts.wrap
  this._decodeAll = this._msgpack && this._msgpack.decode ? this._msgpack.decode[kDecodeAll] : undefined
  this._decodeIncremental = this._msgpack && this._msgpack.decode ? this._msgpack.decode[kDecodeIncremental] : undefined
  this._onValue = (value) => {
    this.push(this._wrap ? { value } : value)
  }
}

inherits(Decoder, Base)

Decoder.prototype._transform = function (buf, enc, done) {
  // The stream is in object mode, so a chunk can be anything. Falsy chunks
  // carry no data; everything else is decoded as a plain Buffer.
  if (!buf) return done()
  try {
    // A DynamicBuffer is flattened: a view if it holds one chunk, else a copy.
    // Plain byte views are normalized too, so shadowed metadata is ignored.
    buf = toBuffer(isDynamicBuffer(buf) ? normalizeDynamicBuffer(buf).slice() : buf)
  } catch (err) {
    this.destroy(err)
    return done()
  }

  let length = buf.length
  const inPlace = this._decodeAll !== undefined

  if (!inPlace || this._chunks.length > 0 || this._decodeState.stack.length > 0) {
    // A value is still pending from earlier chunks (or decode is not ours):
    // the incremental decoder resumes it where it stopped.
    this._chunks.append(buf)

    if (!inPlace) {
      this._decodeBuffered(Infinity)
      return done()
    }

    // The pending value could not end before this chunk, so whatever is left
    // once it is complete is the rest of this chunk, at a value boundary.
    if (!this._decodeBuffered(1)) return done()
    const rest = this._chunks.length
    if (rest === 0) return done()
    if (rest > length) {
      this._decodeBuffered(Infinity)
      return done()
    }
    this._chunks.consume(rest)
    buf = buf.subarray(length - rest)
    length = rest
  }

  // Fast path: with nothing pending, the complete values in this chunk are
  // decoded in place. Only an incomplete tail (a value that continues in a
  // later chunk) is handed to the incremental decoder.
  let consumed
  try {
    consumed = this._decodeAll(buf, this._onValue)
  } catch (err) {
    this.destroy(err)
    return done()
  }

  if (consumed < length) {
    this._chunks.append(buf.subarray(consumed))
    this._decodeBuffered(Infinity)
  }

  done()
}

// Decode up to `limit` of the buffered values with the incremental decoder.
// Returns false when decoding cannot go on: either the buffered value is
// incomplete, or the input is malformed and the stream has been destroyed.
Decoder.prototype._decodeBuffered = function (limit) {
  while (this._chunks.length > 0 && limit-- > 0) {
    try {
      let result = this._decodeIncremental
        ? this._decodeIncremental(this._chunks, this._decodeState)
        : this._msgpack.decode(this._chunks, this._decodeState)
      if (this._wrap) {
        result = { value: result }
      }
      this.push(result)
    } catch (err) {
      if (!(err instanceof this._msgpack.IncompleteBufferError)) {
        this._chunks = new DynamicBuffer()
        this.destroy(err)
      }
      return false
    }
  }

  return true
}

module.exports.decoder = Decoder
module.exports.encoder = Encoder
