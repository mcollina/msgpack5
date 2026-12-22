'use strict'

const util = require('util')
const Buffer = require('safe-buffer').Buffer
const { DynamicBuffer } = require('@platformatic/dynamic-buffer')
const byteViewToBuffer = require('./binary.js').byteViewToBuffer
const getDynamicBuffers = Object.getOwnPropertyDescriptor(DynamicBuffer.prototype, 'buffers').get

exports.IncompleteBufferError = IncompleteBufferError
exports.toBufferList = toBufferList
exports.appendBuffer = appendBuffer
exports.toBuffer = toBuffer
exports.normalizeDynamicBuffer = normalizeDynamicBuffer
exports.isDynamicBuffer = isDynamicBuffer

// Keys of the internal decode entry points used by the streaming decoder. They
// are properties of the public decode function, so they travel with the
// instance.
exports.kDecodeAll = Symbol('msgpack5.decodeAll')
exports.kDecodeIncremental = Symbol('msgpack5.decodeIncremental')

function IncompleteBufferError (message) {
  Error.call(this) // super constructor
  if (Error.captureStackTrace) {
    Error.captureStackTrace(this, this.constructor) // super helper method to include stack trace in error object
  }
  this.name = this.constructor.name
  this.message = message || 'unable to decode'
}

util.inherits(IncompleteBufferError, Error)

// Returns a DynamicBuffer wrapping the given value(s).
// Unlike the DynamicBuffer constructor, nested DynamicBuffer instances are
// unwrapped (mirroring the old `bl([...])` semantics), so their chunks are
// appended rather than stored as a single child buffer.
function toBufferList (buffers) {
  if (isDynamicBuffer(buffers)) return normalizeDynamicBuffer(buffers)

  const db = new DynamicBuffer()
  if (Array.isArray(buffers)) {
    for (let i = 0; i < buffers.length; i++) {
      appendBuffer(db, buffers[i])
    }
  } else {
    appendBuffer(db, buffers)
  }
  return db
}

function appendBuffer (db, value) {
  if (isDynamicBuffer(value)) {
    const buffers = getDynamicBuffers.call(normalizeDynamicBuffer(value))
    for (let i = 0; i < buffers.length; i++) db.append(buffers[i])
    return db
  }

  if (value == null) return db

  db.append(toBuffer(value))
  return db
}

// DynamicBuffer.isDynamicBuffer() checks a symbol marker that any object can
// set. Reading the internal buffers getter brand-checks the instance instead.
// It throws for anything else, and a throw costs microseconds: this runs for
// every Buffer that is encoded and every chunk written to the decoder stream,
// so the marker is used to turn away everything that does not claim to be a
// DynamicBuffer, and only what does is brand-checked.
function isDynamicBuffer (value) {
  if (!DynamicBuffer.isDynamicBuffer(value)) return false
  try {
    getDynamicBuffers.call(value)
    return true
  } catch {
    return false
  }
}

function normalizeDynamicBuffer (value) {
  const buffers = getDynamicBuffers.call(value)
  let length = 0

  for (let i = 0; i < buffers.length; i++) {
    const buffer = toBuffer(buffers[i])
    buffers[i] = buffer
    length += buffer.length
  }

  value.length = length
  return value
}

// Coerces a value to a Buffer, mirroring the old `bl` coercion. A DynamicBuffer
// only takes Buffers: its readers rely on Buffer methods, so storing any other
// kind of chunk in one decodes to wrong values. Throws a TypeError for values
// that Buffer.from() rejects.
function toBuffer (value) {
  if (ArrayBuffer.isView(value)) {
    // Use the view's internal slots rather than shadowable properties, and
    // return a plain Buffer without any own metadata added to the input view.
    return byteViewToBuffer(value)
  }

  if (typeof value === 'number') {
    // coerce numbers to strings, since Buffer(number) allocates
    return Buffer.from(value.toString())
  }

  return Buffer.from(value)
}
