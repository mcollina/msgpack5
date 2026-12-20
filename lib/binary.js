'use strict'

const Buffer = require('safe-buffer').Buffer

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype)
const getTypedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer').get
const getTypedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset').get
const getTypedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get
const getDataViewBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get
const getDataViewByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset').get
const getDataViewByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get

function byteViewLength (value) {
  try {
    return getTypedArrayByteLength.call(value)
  } catch {
    return getDataViewByteLength.call(value)
  }
}

function byteViewToBuffer (value) {
  let buffer
  let byteOffset
  let byteLength

  try {
    buffer = getTypedArrayBuffer.call(value)
    byteOffset = getTypedArrayByteOffset.call(value)
    byteLength = getTypedArrayByteLength.call(value)
  } catch {
    buffer = getDataViewBuffer.call(value)
    byteOffset = getDataViewByteOffset.call(value)
    byteLength = getDataViewByteLength.call(value)
  }

  return Buffer.from(buffer, byteOffset, byteLength)
}

module.exports.byteViewLength = byteViewLength
module.exports.byteViewToBuffer = byteViewToBuffer
