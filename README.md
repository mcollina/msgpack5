msgpack5&nbsp;&nbsp;[![CI](https://github.com/mcollina/msgpack5/workflows/CI/badge.svg)](https://github.com/mcollina/msgpack5/actions?query=workflow%3ACI)
========

A msgpack v5 implementation for node.js, with extension point support.

Install
-------

```bash
npm install msgpack5 --save
```


Usage
-----

```js
const msgpack = require('msgpack5')() // namespace our extensions
const a = new MyType(2, 'a')
const encode = msgpack.encode
const decode = msgpack.decode

msgpack.register(0x42, MyType, mytipeEncode, mytipeDecode)

const hex = encode({ hello: 'world' }).toString('hex')
console.log(hex)
// 81a568656c6c6fa5776f726c64
const obj = decode(Buffer.from(hex, 'hex'))
console.log(obj)
// { hello: 'world' }

console.log(decode(encode({ hello: 'world' })))
// { hello: 'world' }
console.log(encode(a).toString('hex'))
// d5426161
console.log(decode(encode(a)) instanceof MyType)
// true
console.log(decode(encode(a)))
// MyType { value: 'a', size: 2 }

function MyType (size, value) {
  this.value = value
  this.size = size
}

function mytipeEncode (obj) {
  const buf = Buffer.alloc(obj.size)
  buf.fill(obj.value)
  return buf
}

function mytipeDecode (data) {
  const result = new MyType(data.length, data.toString('utf8', 0, 1))

  for (let i = 0; i < data.length; i++) {
    if (data.readUInt8(0) !== data.readUInt8(i)) {
      throw new Error('should all be the same')
    }
  }

  return result
}
```

API
---

<a name="api"></a>

## API

  * <a href="#msgpack"><code><b>msgpack()</b></code></a>
  * <a href="#encode"><code>msgpack().<b>encode()</b></code></a>
  * <a href="#encodeShared"><code>msgpack().<b>encodeShared()</b></code></a>
  * <a href="#decode"><code>msgpack().<b>decode()</b></code></a>
  * <a href="#registerEncoder"><code>msgpack().<b>registerEncoder()</b></code></a>
  * <a href="#registerDecoder"><code>msgpack().<b>registerDecoder()</b></code></a>
  * <a href="#register"><code>msgpack().<b>register()</b></code></a>
  * <a href="#encoder"><code>msgpack().<b>encoder()</b></code></a>
  * <a href="#decoder"><code>msgpack().<b>decoder()</b></code></a>

-------------------------------------------------------
<a name="msgpack"></a>

### msgpack(options(obj))

Creates a new instance on which you can register new types for being
encoded.

options:

- `forceFloat64`, a boolean to that forces all floats to be encoded as 64-bits floats. Defaults to false.
- `sortKeys`, a boolean to force a determinate keys order
- `compatibilityMode`, a boolean that enables "compatibility mode" which doesn't use bin format family and str 8 format. Defaults to false.
- `disableTimestampEncoding`, a boolean that when set disables the encoding of Dates into the [timestamp extension type](https://github.com/msgpack/msgpack/blob/master/spec.md#timestamp-extension-type). Defaults to false.
- `preferMap`, a boolean that forces all maps to be decoded to `Map`s rather than plain objects. This ensures that `decode(encode(new Map())) instanceof Map` and that iteration order is preserved. Defaults to false.
- `mapExtension`, an integer between 0 and 127: the [extension type](https://github.com/msgpack/msgpack/blob/master/spec.md#extension-types) used to encode `Map`s. When set, a `Map` is written as an extension of that type, whose payload is the `Map` as a regular MessagePack map, and decoded back to a `Map` with its keys in the same order, while plain objects keep using the native map format. This is the only way to round-trip data holding both plain objects and `Map`s: `msgpack({ mapExtension: 0x4d })`. Both sides must use the same type, which cannot be passed to `register()` or `registerDecoder()`; other MessagePack implementations see an unknown extension. Unset by default, in which case a `Map` is written as a native map and decoded as a plain object if all its keys are strings (the first such `Map` an instance encodes logs a warning), or as a `Map` otherwise.
- `maxArrayLength`, a non-negative integer that limits the number of elements in a decoded array. Arrays over the limit throw a `RangeError`. Defaults to no limit beyond the MessagePack format maximum.
- `maxMapLength`, a non-negative integer that limits the number of entries in a decoded map. Maps over the limit throw a `RangeError`. Defaults to no limit beyond the MessagePack format maximum.
- `maxDepth`, a non-negative integer that limits how deeply arrays and maps can be nested when decoding. Defaults to 100.
- `protoAction`, a string which can be `error|ignore|remove` that determines what happens when decoding a plain object with a `__proto__` property which would cause prototype poisoning. `error` (the default when omitted) throws an error, `remove` removes the property, `ignore` (not recommended) allows the property, thereby causing prototype poisoning on the decoded object. Any other value throws a `TypeError`.

-------------------------------------------------------
<a name="encode"></a>

### encode(object)

Encodes `object` in msgpack, returns a `Buffer`.

-------------------------------------------------------
<a name="encodeShared"></a>

### encodeShared(object)

Encodes `object` in msgpack and returns a `Buffer` view over a reusable,
instance-owned output buffer. This avoids allocating a new output buffer when
repeatedly encoding large values of a similar size.

The returned bytes are valid only until the next call to `encodeShared()` on
the same msgpack instance. Consume them synchronously, or copy them with
`Buffer.from(result)` before retaining them or passing them to asynchronous
code. Calls to `encode()` use separate storage and do not invalidate an
`encodeShared()` result. The instance retains its largest shared output buffer
until it is garbage-collected.

-------------------------------------------------------
<a name="decode"></a>

### decode(buf)

Decodes buf from in msgpack. `buf` can be a `Buffer` or a `DynamicBuffer` instance.

In order to support a stream interface, a user must pass in a `DynamicBuffer` instance.

-------------------------------------------------------
<a name="registerEncoder"></a>

### registerEncoder(check(obj), encode(obj))

Register a new custom object type for being automatically encoded.
The arguments are:

- `check`, a function that will be called to check if the passed
  object should be encoded with the `encode` function
- `encode`, a function that will be called to encode an object in binary
  form; this function __must__ return a `Buffer` which include the same type
  for [registerDecoder](#registerDecoder).

-------------------------------------------------------
<a name="registerDecoder"></a>

### registerDecoder(type, decode(buf))

Register a new custom object type for being automatically decoded.
The arguments are:

- `type`, is a greater than zero integer identificating the type once serialized
- `decode`, a function that will be called to decode the object from
  the passed `Buffer`


-------------------------------------------------------
<a name="register"></a>

### register(type, constructor, encode(obj), decode(buf))

Register a new custom object type for being automatically encoded and
decoded. The arguments are:

- `type`, is a greater than zero integer identificating the type once serialized
- `constructor`, the function that will be used to match the objects
  with `instanceof`
- `encode`, a function that will be called to encode an object in binary
  form; this function __must__ return a `Buffer` that can be
  deserialized by the `decode` function
- `decode`, a function that will be called to decode the object from
  the passed `Buffer`

This is just a commodity that calls
[`registerEncoder`](#registerEncoder) and
[`registerDecoder`](#registerDecoder) internally.

-------------------------------------------------------
<a name="encoder"></a>

### encoder(options)

Builds a stream in object mode that encodes msgpack.

Supported options:
* `wrap`, objects should be passed to encoder in wrapped object {value: data}. Wrap option should be used if you need to pass null to encoder.


-------------------------------------------------------
<a name="decoder"></a>

### decoder(options)

Builds a stream in object mode that decodes msgpack.

Supported options:
* `wrap`, decoded objects returned in wrapped object {value: data}. Wrap option should be used if stream contains msgpack nil.


LevelUp Support
---------------

__msgpack5__ can be used as a LevelUp
[`valueEncoding`](https://github.com/rvagg/node-levelup#leveluplocation-options-callback) straight away:

```js
const level = require('level')
const msgpack = require('msgpack5')
const pack = msgpack()
const db = level('foo', {
  valueEncoding: pack
})
const obj = { my: 'obj' }

db.put('hello', obj, function (err) {
  if (err) throw err
  db.get('hello', function (err, result) {
    if (err) throw err
    console.log(result)
    db.close()
  })
})
```

Benchmarks
----------

`benchmarks/` contains a self-contained throughput harness. It compares msgpack5
against whatever comparison libraries are installed (`msgpackr`, `msgpack-lite`,
`@msgpack/msgpack`) and against JSON, over generated datasets in
`benchmarks/data/`. `msgpackr` is measured twice: in pure JavaScript, and with
`msgpackr-extract`, the optional native addon it uses to decode strings.

### Results

Operations per second, higher is better, from `npm run bench` on an
Apple M4 Max with Node.js 24.18.0. The libraries were msgpackr 2.1.4 (with
`useRecords: false`, so it writes standard MessagePack), msgpackr-extract 3.0.7,
msgpack-lite 0.1.27 and @msgpack/msgpack 3.1.3. Differences of a few percent
between runs are noise (up to 10% on `mixed.json`, where msgpack5 and msgpackr
are level on encode), and results on other hardware, Node.js versions and
payload shapes will differ.

`sample-large.json` (18 KB of JSON, an array of string-heavy records):

| Library                     | Encode | Decode |
|-----------------------------|-------:|-------:|
| msgpack5                    | 42,039 | 40,339 |
| msgpackr                    | 36,256 | 21,114 |
| msgpackr + msgpackr-extract | 37,181 | 27,736 |
| msgpack-lite                | 19,435 |  7,078 |
| @msgpack/msgpack            | 18,031 | 17,895 |
| JSON                        | 54,125 | 42,564 |

`example4.json` (13 KB of JSON, nested objects with medium-length strings):

| Library                     | Encode | Decode |
|-----------------------------|-------:|-------:|
| msgpack5                    | 59,525 | 56,275 |
| msgpackr                    | 42,653 | 29,767 |
| msgpackr + msgpackr-extract | 44,725 | 43,778 |
| msgpack-lite                | 24,875 |  9,208 |
| @msgpack/msgpack            | 22,550 | 27,311 |
| JSON                        | 94,400 | 53,750 |

`example5.json` (210 bytes of JSON, a small shallow object):

| Library                     |    Encode |    Decode |
|-----------------------------|----------:|----------:|
| msgpack5                    | 3,041,000 | 3,218,975 |
| msgpackr                    | 2,475,300 | 2,179,150 |
| msgpackr + msgpackr-extract | 2,499,850 | 1,932,475 |
| msgpack-lite                |   941,925 |   473,475 |
| @msgpack/msgpack            | 1,254,575 | 1,376,550 |
| JSON                        | 3,310,225 | 2,332,700 |

`mixed.json` (117 KB of JSON, 500 records of numbers and short strings):

| Library                     | Encode | Decode |
|-----------------------------|-------:|-------:|
| msgpack5                    |  5,110 |  5,239 |
| msgpackr                    |  4,842 |  2,928 |
| msgpackr + msgpackr-extract |  4,909 |  3,088 |
| msgpack-lite                |  2,145 |    767 |
| @msgpack/msgpack            |  3,225 |  3,400 |
| JSON                        |  5,816 |  4,246 |

### Running the benchmarks

```sh
npm install          # pulls in the optional comparison libraries
npm run bench        # head-to-head encode/decode per dataset (ops/sec + ratios)
npm run bench:stream # streaming .decoder() throughput vs msgpackr
npm run bench:gen    # regenerate the datasets in benchmarks/data/
```

The datasets are generated deterministically by
[`benchmarks/gen-data.js`](benchmarks/gen-data.js) and written to
`benchmarks/data/` (git-ignored). Each function runs under a fixed wall-clock
budget (default 4000 ms, override with `BENCH_MS`), counting iterations to
produce ops/sec. Round-trips are verified against the source JSON, and missing
comparison libraries are skipped.

To compare two local msgpack5 checkouts (for example an optimization branch
against a baseline worktree), use the A/B harness. It interleaves encode/decode
rounds on `benchmarks/data/sample-large.json`, then reports the median ops/sec
per build and a new/old ratio (ratio > 1 means the NEW build is faster):

```sh
AB_OLD=/path/to/baseline AB_NEW=/path/to/current npm run bench:ab
```

Related projects
----------------

- [msgpack5rpc](http://npmjs.com/package/msgpack5rpc): An implementation of the
  [msgpack-rpc spec](https://github.com/msgpack-rpc/msgpack-rpc/blob/master/spec.md)
  on top of this library.

Disclaimer
----------

This library is built fully on JS and on `@platformatic/dynamic-buffer` to
simplify the code. Every improvement that keeps the same API is welcome.

Acknowledgements
----------------

This project was kindly sponsored by [nearForm](http://nearform.com).


This library was originally built as the data format for
[JSChan](http://npm.im/jschan).

License
-------

MIT
