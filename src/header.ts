// parse a 512-byte header block to a data object, or vice-versa
// encode returns `true` if a pax extended header is needed, because
// the data could not be faithfully encoded in a simple header.
// (Also, check header.needPax to see if it needs a pax header.)

import {
  decodeUtf8,
  encodeUtf8Into,
  isUint8Array,
  utf8Length,
  writeAscii,
} from './bytes.js'
import * as large from './large-numbers.js'
import { basename, dirname, normalize } from './path.js'
import type { EntryTypeCode, EntryTypeName } from './types.js'
import * as types from './types.js'

const notNegative = (n?: number): number | undefined =>
  n === undefined || n < 0 ? undefined : n

export type HeaderData = {
  path?: string
  mode?: number
  uid?: number
  gid?: number
  size?: number
  cksum?: number
  type?: EntryTypeName | 'Unsupported'
  linkpath?: string
  uname?: string
  gname?: string
  devmaj?: number
  devmin?: number
  atime?: Date
  ctime?: Date
  mtime?: Date

  // fields that are common in extended PAX headers, but not in the
  // "standard" tar header block
  charset?: string
  comment?: string
  dev?: number
  ino?: number
  nlink?: number
  /** A PAX header has a `GNU.sparse.` field. */
  sparse?: boolean
}

export class Header implements HeaderData {
  cksumValid: boolean = false
  needPax: boolean = false
  /**
   * `encode()` wrote only the first part of the path or of the link
   * target, because it does not fit the header. Without a PAX header,
   * the entry has a different name or a different target.
   */
  cut: boolean = false
  nullBlock: boolean = false

  block?: Uint8Array
  path?: string
  mode?: number
  uid?: number
  gid?: number
  size?: number
  cksum?: number
  #type: EntryTypeCode | 'Unsupported' = 'Unsupported'
  linkpath?: string
  uname?: string
  gname?: string
  devmaj: number = 0
  devmin: number = 0
  atime?: Date
  ctime?: Date
  mtime?: Date

  charset?: string
  comment?: string
  sparse?: boolean

  constructor(
    data?: Uint8Array | HeaderData,
    off: number = 0,
    ex?: HeaderData,
    gex?: HeaderData,
  ) {
    if (isUint8Array(data)) {
      this.decode(data, off || 0, ex, gex)
    } else if (data) {
      this.#slurp(data)
    }
  }

  decode(buf: Uint8Array, off: number, ex?: HeaderData, gex?: HeaderData) {
    if (!off) {
      off = 0
    }

    if (!buf || !(buf.length >= off + 512)) {
      throw new Error('need 512 bytes for header')
    }

    // Decode the typeflag (independent of any pending PAX/GNU extended
    // header) up front so we can tell whether THIS block is itself an
    // intermediary extension header (PAX `x`/`g`, GNU long-name `L`,
    // GNU long-link `K`). Per POSIX pax, a PAX extended header
    // describes the *next file entry*, not the extension headers that
    // may sit between it and that file. Applying the pending PAX
    // overrides (notably `size`) to an intervening `L`/`K`/`x`/`g`
    // header desynchronizes the stream relative to other tar
    // implementations and enables tar interpretation-conflict /
    // file-smuggling attacks.
    const t = decString(buf, off + 156, 1)
    const isMeta = /^[xgXLK]$/.test(t)
    const exForFields = isMeta ? undefined : ex
    const gexForFields = isMeta ? undefined : gex

    this.path = exForFields?.path ?? decString(buf, off, 100)
    this.mode =
      exForFields?.mode ??
      gexForFields?.mode ??
      decNumber(buf, off + 100, 8)
    this.uid =
      exForFields?.uid ?? gexForFields?.uid ?? decNumber(buf, off + 108, 8)
    this.gid =
      exForFields?.gid ?? gexForFields?.gid ?? decNumber(buf, off + 116, 8)

    this.size = notNegative(
      // A global header does not set a size.
      exForFields?.size ?? decSize(buf, off + 124),
    )
    this.mtime =
      exForFields?.mtime ??
      gexForFields?.mtime ??
      decDate(buf, off + 136, 12)
    this.cksum = decCksum(buf, off + 148)

    // if we have extended or global extended headers, apply them now
    // See https://github.com/npm/node-tar/pull/187
    // Apply global before local, so it overrides. Never slurp the pending
    // extended-header fields onto an intermediary extension header.
    if (gexForFields) this.#slurp(gexForFields, true)
    if (exForFields) this.#slurp(exForFields)

    // old tar versions marked dirs as a file with a trailing /
    if (types.isCode(t)) {
      this.#type = t || '0'
    }
    // tar implementations sometimes incorrectly put the stat(dir).size
    // as the size in the tarball, even though Directory entries are
    // not able to have any body at all.  In the very rare chance that
    // it actually DOES have a body, we weren't going to do anything with
    // it anyway, and it'll just be a warning about an invalid header.
    if (this.#type === '5') {
      this.size = 0
    }
    // GNU tar and Python read the body of a file with a name that
    // ends with a slash. bsdtar does not. The size stays, so that the
    // parser can stop at a size that is not 0.
    if (this.#type === '0' && this.path.slice(-1) === '/') {
      this.#type = '5'
    }

    this.linkpath = decString(buf, off + 157, 100)
    // Other tar programs do not check the version after the magic.
    if (decodeUtf8(buf, off + 257, off + 263) === 'ustar\0') {
      this.uname =
        exForFields?.uname ??
        gexForFields?.uname ??
        decString(buf, off + 265, 32)
      this.gname =
        exForFields?.gname ??
        gexForFields?.gname ??
        decString(buf, off + 297, 32)
      this.devmaj =
        exForFields?.devmaj ??
        gexForFields?.devmaj ??
        decNumber(buf, off + 329, 8) ??
        0
      this.devmin =
        exForFields?.devmin ??
        gexForFields?.devmin ??
        decNumber(buf, off + 337, 8) ??
        0
      if (buf[off + 475] !== 0) {
        // definitely a prefix, definitely >130 chars.
        const prefix = decString(buf, off + 345, 155)
        if (prefix) this.path = prefix + '/' + this.path
      } else {
        const prefix = decString(buf, off + 345, 130)
        if (prefix) {
          this.path = prefix + '/' + this.path
        }
        this.atime = ex?.atime ?? gex?.atime ?? decDate(buf, off + 476, 12)
        this.ctime = ex?.ctime ?? gex?.ctime ?? decDate(buf, off + 488, 12)
      }
    }

    let sum = 8 * 0x20
    // The number of bytes that are negative as a signed byte.
    let high = 0
    for (let i = off; i < off + 148; i++) {
      sum += buf[i] as number
      high += (buf[i] as number) >> 7
    }

    for (let i = off + 156; i < off + 512; i++) {
      sum += buf[i] as number
      high += (buf[i] as number) >> 7
    }

    // Some old tar programs wrote the sum of the bytes as signed
    // numbers. bsdtar, GNU tar, and Python `tarfile` read the two
    // sums.
    this.cksumValid = sum === this.cksum || sum - 256 * high === this.cksum
    if (this.cksum === undefined && sum === 8 * 0x20) {
      this.nullBlock = true
    }
  }

  #slurp(ex: HeaderData, gex: boolean = false) {
    Object.assign(
      this,
      Object.fromEntries(
        Object.entries(ex).filter(([k, v]) => {
          // A global extended header does not set a path, a
          // linkpath, or a size. Also, any null/undefined values are
          // ignored.
          return !(
            v === null ||
            v === undefined ||
            (k === 'size' && (gex || Number(v) < 0)) ||
            (k === 'path' && gex) ||
            (k === 'linkpath' && gex) ||
            k === 'global'
          )
        }),
      ),
    )
  }

  encode(buf?: Uint8Array, off: number = 0) {
    if (!buf) {
      buf = this.block = new Uint8Array(512)
    }

    if (this.#type === 'Unsupported') {
      this.#type = '0'
    }

    if (!(buf.length >= off + 512)) {
      throw new Error('need 512 bytes for header')
    }

    const prefixSize = this.ctime || this.atime ? 130 : 155
    const split = splitPrefix(this.path || '', prefixSize)
    const path = split[0]
    const prefix = split[1]
    this.needPax = !!split[2]
    this.cut = split[2] || utf8Length(this.linkpath ?? '') > 100

    this.needPax = encString(buf, off, 100, path) || this.needPax
    this.needPax = encNumber(buf, off + 100, 8, this.mode) || this.needPax
    this.needPax = encNumber(buf, off + 108, 8, this.uid) || this.needPax
    this.needPax = encNumber(buf, off + 116, 8, this.gid) || this.needPax
    this.needPax = encNumber(buf, off + 124, 12, this.size) || this.needPax
    this.needPax = encDate(buf, off + 136, 12, this.mtime) || this.needPax
    buf[off + 156] = Number(this.#type.codePointAt(0))
    this.needPax =
      encString(buf, off + 157, 100, this.linkpath) || this.needPax
    writeAscii('ustar\u000000', buf, off + 257)
    this.needPax =
      encString(buf, off + 265, 32, this.uname) || this.needPax
    this.needPax =
      encString(buf, off + 297, 32, this.gname) || this.needPax
    this.needPax =
      encNumber(buf, off + 329, 8, this.devmaj) || this.needPax
    this.needPax =
      encNumber(buf, off + 337, 8, this.devmin) || this.needPax
    this.needPax =
      encString(buf, off + 345, prefixSize, prefix) || this.needPax
    if (buf[off + 475] !== 0) {
      this.needPax = encString(buf, off + 345, 155, prefix) || this.needPax
    } else {
      this.needPax = encString(buf, off + 345, 130, prefix) || this.needPax
      this.needPax =
        encDate(buf, off + 476, 12, this.atime) || this.needPax
      this.needPax =
        encDate(buf, off + 488, 12, this.ctime) || this.needPax
    }

    let sum = 8 * 0x20
    for (let i = off; i < off + 148; i++) {
      sum += buf[i] as number
    }

    for (let i = off + 156; i < off + 512; i++) {
      sum += buf[i] as number
    }

    this.cksum = sum
    encNumber(buf, off + 148, 8, this.cksum)
    this.cksumValid = true

    return this.needPax
  }

  get type(): EntryTypeName {
    return (
      this.#type === 'Unsupported'
        ? this.#type
        : types.name.get(this.#type)
    ) as EntryTypeName
  }

  get typeKey(): EntryTypeCode | 'Unsupported' {
    return this.#type
  }

  set type(type: EntryTypeCode | EntryTypeName | 'Unsupported') {
    const c = String(types.code.get(type as EntryTypeName))
    if (types.isCode(c) || c === 'Unsupported') {
      this.#type = c
    } else if (types.isCode(type)) {
      this.#type = type
    } else {
      throw new TypeError('invalid entry type: ' + type)
    }
  }
}

// Split a path into the name field and the prefix field. The prefix
// is the longest directory part of the path that fits in its field.
// The path can come from an archive and be very long, so the time
// must be linear in its length.
const splitPrefix = (
  p: string,
  prefixSize: number,
): [string, string, boolean] => {
  const pathSize = 100
  if (utf8Length(p) < pathSize) return [p, '', false]
  const root = p.charAt(0) === '/' ? '/' : '.'

  // first set prefix to the dir, and path to the base
  let prefix = dirname(p)
  let pp = basename(p)
  let first = true
  do {
    // A string with more characters than the field has bytes does
    // not fit. Do not count the bytes of such a string.
    if (prefix.length <= prefixSize && utf8Length(prefix) <= prefixSize) {
      if (!first) {
        // The path is the part of `p` after the prefix, with no
        // slash at its start or its end.
        let start = prefix.length
        let end = p.length
        while (p.charCodeAt(start) === 47) start++
        while (end > start && p.charCodeAt(end - 1) === 47) end--
        pp = normalize(p.slice(start, end))
      }
      // The prefix fits. If the path does not fit, cut it.
      return utf8Length(pp) <= pathSize
        ? [pp, prefix, false]
        : [pp.slice(0, pathSize - 1), prefix, true]
    }
    // make path take a bit from prefix
    prefix = dirname(prefix)
    first = false
  } while (prefix !== root)

  // at this point, found no resolution, just truncate
  return [p.slice(0, pathSize - 1), '', true]
}

// The string ends at the first NUL, or at the end of the field.
const decString = (buf: Uint8Array, off: number, size: number) => {
  let end = off
  const max = Math.min(off + size, buf.length)
  while (end < max && buf[end] !== 0) end++
  return decodeUtf8(buf, off, end)
}

const decDate = (buf: Uint8Array, off: number, size: number) =>
  numToDate(decNumber(buf, off, size))

const numToDate = (num?: number) =>
  num === undefined ? undefined : new Date(num * 1000)

const decNumber = (buf: Uint8Array, off: number, size: number) =>
  Number(buf[off]) & 0x80
    ? decLarge(buf.subarray(off, off + size))
    : decSmallNumber(buf, off, size)

// A base-256 field that is not valid has no value.
const decLarge = (buf: Uint8Array) => {
  try {
    return large.parse(buf)
  } catch {
    return undefined
  }
}

// The size sets where the next header is. Other tar programs read a
// field that is not only octal digits in different ways, so such a
// field has no value. A field with no digits is 0.
const decSize = (buf: Uint8Array, off: number) => {
  if (Number(buf[off]) & 0x80) return decNumber(buf, off, 12)
  // Spaces, octal digits, spaces, then only NUL bytes.
  // No byte after the first NUL has a value.
  const end = Math.min(off + 12, buf.length)
  let i = off
  while (i < end && buf[i] === 0x20) i++
  let v = 0
  let d = 0
  while (i < end && (d = (buf[i] as number) - 0x30) >= 0 && d < 8) {
    v = v * 8 + d
    i++
  }
  while (i < end && buf[i] === 0x20) i++
  while (i < end) if (buf[i++] !== 0) return undefined
  return v
}

// The checksum field is 8 bytes: spaces, octal digits, then the end
// of the field, a NUL, or a space. No byte after that has a value.
// bsdtar, GNU tar, and Python `tarfile` all refuse each other byte
// after the digits, so such a field has no value.
const decCksum = (buf: Uint8Array, off: number) => {
  const end = Math.min(off + 8, buf.length)
  let i = off
  while (i < end && isSpace(buf[i])) i++
  const start = i
  let v = 0
  let d = 0
  while (i < end && (d = (buf[i] as number) - 0x30) >= 0 && d < 8) {
    v = v * 8 + d
    i++
  }
  if (i === start) return undefined
  return i === end || buf[i] === 0 || isSpace(buf[i]) ? v : undefined
}

// The bytes that `isspace` of C gives as a space.
const isSpace = (c?: number) => c === 0x20 || (c! >= 0x09 && c! <= 0x0d)

const nanUndef = (value: number) => (isNaN(value) ? undefined : value)

// A field that starts with an octal digit is read from the bytes. The
// value ends at the first byte that is not an octal digit, as parseInt.
const decSmallNumber = (buf: Uint8Array, off: number, size: number) => {
  let d = Number(buf[off]) - 0x30
  if (!(d >= 0 && d < 8)) {
    return nanUndef(parseInt(decString(buf, off, size).trim(), 8))
  }
  const end = Math.min(off + size, buf.length)
  let v = 0
  let i = off
  while (i < end && (d = (buf[i] as number) - 0x30) >= 0 && d < 8) {
    v = v * 8 + d
    i++
  }
  return v
}

// the maximum encodable as a null-terminated octal, by field size
const MAXNUM = {
  12: 0o77777777777,
  8: 0o7777777,
}

const encNumber = (
  buf: Uint8Array,
  off: number,
  size: 12 | 8,
  num?: number,
) =>
  num === undefined
    ? false
    : num > MAXNUM[size] || num < 0
      ? (large.encode(num, buf.subarray(off, off + size)), true)
      : (encSmallNumber(buf, off, size, num), false)

const encSmallNumber = (
  buf: Uint8Array,
  off: number,
  size: number,
  num: number,
) => writeAscii(octalString(num, size), buf, off)

const octalString = (num: number, size: number) =>
  padOctal(Math.floor(num).toString(8), size)

const padOctal = (str: string, size: number) =>
  (str.length === size - 1
    ? str
    : '0'.repeat(size - str.length - 2) + str + ' ') + '\0'

// The ustar field stores whole seconds. A fraction is not an integer,
// and the base-256 encoder rejects it. Flooring matches the octal field.
const encDate = (
  buf: Uint8Array,
  off: number,
  size: 8 | 12,
  date?: Date,
) =>
  date === undefined
    ? false
    : encNumber(buf, off, size, Math.floor(date.getTime() / 1000))

// pad with nulls, return true if it's longer or non-ascii
const encString = (
  buf: Uint8Array,
  off: number,
  size: number,
  str?: string,
) =>
  str === undefined
    ? false
    : (encodeUtf8Into(str, buf, off, size),
      str.length !== utf8Length(str) || str.length > size)
