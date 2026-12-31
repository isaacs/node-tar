// Compare the entries that this package reads from an archive with
// the entries that bsdtar, GNU tar, and Python `tarfile` read.
//
// Each archive is: the file `first`, a `carrier` entry, the bytes of
// a complete entry named `hidden`, the file `last`, and the end
// blocks. The size of `carrier` says if `hidden` is its body or the
// next entry. Each case writes that size, or a different part of the
// carrier, in an unusual way. A reader that gets a different size
// than a second reader shows a different list of entries.
//
// The rule: a different program that reads the archive with no error
// must show each entry that this package shows, in the same order.
// If this package also gives no warning, the two lists are equal.
//
// The environment sets the run:
// - TAR_DIFF_TOOLS: tools that must be there, for example
//   "bsdtar,gnutar,python". A tool that is not installed is skipped
//   if it is not in this list.
// - TAR_DIFF_SEED, TAR_DIFF_COUNT: the seed and the number of the
//   random cases.
import { spawnSync } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { resolve } from 'node:path'
import { assert, describe, test } from 'ubqtest'
import { Parser } from '../src/parser.js'
import { cat, isWindows, rec, testdir } from './helpers.js'

type Field = string | Uint8Array

const bytes = (v: Field) =>
  typeof v === 'string' ? new Uint8Array(Buffer.from(v, 'latin1')) : v
const octal = (n: number, len: number) =>
  n.toString(8).padStart(len - 1, '0') + '\0'
// A base-256 number field of `len` bytes with the first byte `lead`.
const base256 = (lead: number, n: number, len: number) => {
  const b = new Uint8Array(len)
  for (let i = len - 1; i > 0; i--) {
    b[i] = n % 256
    n = Math.floor(n / 256)
  }
  b[0] = lead
  return b
}

type Raw = {
  name: string
  size?: Field
  type?: string
  link?: string
  mode?: Field
  uid?: Field
  mtime?: Field
  magic?: string
  prefix?: string
  // The bytes from offset 386: the 4 extents of a GNU sparse header,
  // the byte that says that extension blocks follow, and the size of
  // the file.
  sparse?: Field
  // The checksum field, from the sum of the bytes as unsigned and as
  // signed numbers.
  cksum?: (sum: number, signed: number) => string
}

// A header block. Each field is written as given, so a field can
// hold bytes that are not valid.
const header = (h: Raw) => {
  const b = new Uint8Array(512)
  const put = (off: number, v: Field) => b.set(bytes(v), off)
  put(0, h.name)
  put(100, h.mode ?? octal(0o644, 8))
  put(108, h.uid ?? octal(0, 8))
  put(116, octal(0, 8))
  put(124, h.size ?? octal(0, 12))
  put(136, h.mtime ?? octal(0, 12))
  put(156, h.type ?? '0')
  put(157, h.link ?? '')
  put(257, h.magic ?? 'ustar\x0000')
  put(345, h.prefix ?? '')
  put(386, h.sparse ?? '')
  b.fill(0x20, 148, 156)
  let sum = 0
  let signed = 0
  for (const c of b) {
    sum += c
    signed += c > 127 ? c - 256 : c
  }
  put(148, (h.cksum ?? (s => octal(s, 7) + ' '))(sum, signed))
  return b
}

const pad = (data: Uint8Array) =>
  cat(data, new Uint8Array((512 - (data.length % 512)) % 512))
const entry = (h: Raw, body: Field = '') => {
  const data = bytes(body)
  return cat(header({ size: octal(data.length, 12), ...h }), pad(data))
}

const HIDDEN = entry({ name: 'hidden' }, 'x')
const N = HIDDEN.length
const SIZE = rec('size', String(N))
const paxEntry = (body: Field, type = 'x') =>
  entry({ name: 'PaxHeader/p', type }, body)
const longName = (name: string, type = 'L') =>
  entry({ name: '././@LongLink', type }, name + '\0')

// A variant of one part of the carrier. `meta` is the entries before
// the header of the carrier. `zero` means that `meta` gives the size,
// so the size field of the carrier is 0 when the variant is alone.
type Variant = {
  label: string
  meta?: Uint8Array
  zero?: boolean
  h?: Partial<Raw>
  // The blocks between the header of the carrier and `hidden`.
  ext?: Uint8Array
  // The blocks between `hidden` and `last`.
  gap?: Uint8Array
  // The blocks after `last`.
  end?: Uint8Array
}

const paxSizes = [
  String(N),
  '0' + N,
  '+' + N,
  ' ' + N,
  N + ' ',
  N + '\0',
  N + '\0 9',
  '1_024',
  N + '.0',
  N + 'e0',
  '0x400',
  '1e3',
  '',
  '0',
  '-1',
  '9'.repeat(30),
  new Uint8Array(Buffer.from('１０２４')),
]

const paxBodies: [string, Field][] = [
  ['text after the records', cat(SIZE, bytes('garbage'))],
  ['text before the records', cat(bytes('garbage\n'), SIZE)],
  ['a record with a short length', cat(bytes('5 x=12345\n'), SIZE)],
  ['a record with length 0', cat(bytes('0 x=1\n'), SIZE)],
  ['a record longer than the body', `99 size=${N}\n`],
  ['a length with a 0 first', `014 size=${N}\n`],
  ['a length with a + first', `+14 size=${N}\n`],
  ['a length with a space first', ` 14 size=${N}\n`],
  ['two spaces before the size key', rec(' size', String(N))],
  ['a tab before the size key', rec('\tsize', String(N))],
  ['two spaces before a path key', cat(rec(' path', 'renamed'), SIZE)],
  ['a record with no newline', `13 size=${N}X`],
  ['a record with no =', `13 size ${N}\n`],
  ['a record with no key', cat(bytes('6 =1\n'), SIZE)],
  ['NUL bytes after the records', cat(SIZE, new Uint8Array(10))],
  ['NUL bytes before the records', cat(new Uint8Array(10), SIZE)],
  ['size 0, then the size', cat(rec('size', '0'), SIZE)],
  ['the size, then size 0', cat(SIZE, rec('size', '0'))],
  ['a bad size, then the size', cat(rec('size', 'x'), SIZE)],
  ['the size, then a bad size', cat(SIZE, rec('size', 'x'))],
  ['SIZE in capitals', rec('SIZE', String(N))],
  ['a path and the size', cat(rec('path', 'renamed'), SIZE)],
  ['a path with a NUL', cat(rec('path', 're\0named'), SIZE)],
  ['a path with no value', cat(rec('path', ''), SIZE)],
  ['a bad record after a path', cat(rec('path', 'renamed'), bytes('x'))],
  [
    'a bad record before a path',
    cat(bytes('x\n'), rec('path', 'renamed')),
  ],
]

const big = 'A'.repeat(1100000)

const metas: Variant[] = [
  ...paxSizes.map(v => ({
    label: `PAX size=${JSON.stringify(Buffer.from(bytes(v)).toString())}`,
    meta: paxEntry(rec('size', bytes(v))),
    zero: true,
  })),
  ...paxBodies.map(([label, body]) => ({
    label: `PAX body: ${label}`,
    meta: paxEntry(body),
    zero: true,
  })),
  {
    label: 'a PAX header of more than 1 MiB',
    meta: paxEntry(cat(SIZE, rec('comment', big))),
    zero: true,
  },
  {
    label: 'a GNU long name of more than 1 MiB',
    meta: longName(big),
  },
  { label: 'a GNU long name', meta: longName('n'.repeat(150)) },
  {
    label: 'two GNU long names',
    meta: cat(longName('one'), longName('two')),
  },
  { label: 'a GNU long link name', meta: longName('first', 'K') },
  {
    label: 'a PAX header, then a GNU long name',
    meta: cat(paxEntry(SIZE), longName('long')),
    zero: true,
  },
  {
    label: 'a PAX header with size 0, then a GNU long name',
    meta: cat(paxEntry(rec('size', '0')), longName('long')),
  },
  {
    label: 'a PAX header, then a GNU long link name',
    meta: cat(paxEntry(SIZE), longName('first', 'K')),
    zero: true,
  },
  {
    label: 'a GNU long name, then a PAX header',
    meta: cat(longName('long'), paxEntry(SIZE)),
    zero: true,
  },
  {
    label: 'a GNU long name, then a PAX path',
    meta: cat(longName('long'), paxEntry(rec('path', 'renamed'))),
  },
  {
    label: 'a GNU long name, then a PAX linkpath',
    meta: cat(longName('long'), paxEntry(rec('linkpath', 'to'))),
  },
  {
    label: 'a GNU long link name, then a PAX path',
    meta: cat(longName('to', 'K'), paxEntry(rec('path', 'renamed'))),
  },
  {
    label: 'a PAX path that ends with a slash',
    meta: paxEntry(rec('path', 'renamed/')),
  },
  {
    label: 'a GNU long name that ends with a slash',
    meta: longName('long/'),
  },
  {
    label: 'two PAX headers, the size in the first',
    meta: cat(paxEntry(SIZE), paxEntry(rec('path', 'renamed'))),
    zero: true,
  },
  {
    label: 'two PAX headers, the size in the second',
    meta: cat(paxEntry(rec('size', '0')), paxEntry(SIZE)),
    zero: true,
  },
  {
    label: 'a global PAX header with the size',
    meta: paxEntry(SIZE, 'g'),
    zero: true,
  },
  {
    label: 'a global PAX header with a path',
    meta: paxEntry(rec('path', 'renamed'), 'g'),
  },
  {
    label: 'a PAX header, then a global PAX header',
    meta: cat(paxEntry(SIZE), paxEntry(rec('comment', 'c'), 'g')),
    zero: true,
  },
  {
    label: 'a PAX header of type X',
    meta: paxEntry(SIZE, 'X'),
    zero: true,
  },
  {
    label: 'a PAX header with no body',
    meta: paxEntry(''),
  },
]

const sizes: Variant[] = (
  [
    ['0', octal(0, 12)],
    ['short, with a NUL', '2000\0'],
    ['spaces first', '       2000\0'],
    ['spaces last', '2000        '],
    ['12 digits', '000000002000'],
    ['text after a space', '2000 junk\0'],
    ['a letter after the digits', '2000x\0'],
    ['all NUL', ''],
    ['all spaces', ' '.repeat(12)],
    ['a NUL first', '\x002000\0'],
    ['a + first', '+2000\0'],
    ['a - first', '-2000\0'],
    ['the digit 8', '8\0'],
    ['the digit 8 last', '2008\0'],
    ['hex', '0x400\0'],
    ['base 256', base256(0x80, N, 12)],
    ['base 256, first byte 0x81', base256(0x81, N, 12)],
    ['base 256, first byte 0xc0', base256(0xc0, N, 12)],
    ['base 256, too large', base256(0x80, 2 ** 60, 12).fill(0x7f, 1, 5)],
    ['base 256, -1', new Uint8Array(12).fill(0xff)],
    ['base 256, first byte 0xff', base256(0xff, N, 12)],
  ] as [string, Field][]
).map(([label, size]) => ({ label: `size field: ${label}`, h: { size } }))

const types: Variant[] = [
  '\0',
  '7',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  'S',
  'D',
  'M',
  'V',
  'N',
  'A',
  'I',
  'Z',
  'x',
  'X',
  'g',
  'L',
  'K',
]
  .map(type => ({
    label: `type ${JSON.stringify(type)}`,
    h: {
      type,
      name: type === '5' ? 'carrier/' : 'carrier',
      link: type === '1' || type === '2' ? 'first' : '',
    },
  }))
  .concat(
    ['0', '\0', '7', 'S', 'D', 'Z'].map(type => ({
      label: `type ${JSON.stringify(type)}, name with a slash`,
      h: { type, name: 'carrier/', link: '' },
    })),
  )

const numbers: Variant[] = (['mode', 'uid', 'mtime'] as const).flatMap(
  field => {
    const len = field === 'mtime' ? 12 : 8
    return (
      [
        ['first byte 0x81', base256(0x81, 1, len)],
        [
          'base 256, too large',
          new Uint8Array(len).fill(0x7f).fill(0x80, 0, 1),
        ],
        ['base 256, negative', new Uint8Array(len).fill(0xff)],
        ['letters', 'zzzzzzz\0'],
        ['spaces', ' '.repeat(len)],
      ] as [string, Field][]
    ).map(([label, v]) => ({
      label: `${field} field: ${label}`,
      h: { [field]: v },
    }))
  },
)

const magics: Variant[] = [
  ['ustar', 'ustar\x0000'],
  ['GNU', 'ustar  \0'],
  ['none', ''],
  ['no version', 'ustar\0'],
  ['version 01', 'ustar\x0001'],
  ['version of spaces', 'ustar\0  '],
  ['a space after ustar', 'ustar 00'],
  ['GNU with no NUL', 'ustar  x'],
  ['capitals', 'USTAR\x0000'],
].flatMap(([label, magic]) => [
  { label: `magic: ${label}`, h: { magic } },
  { label: `magic: ${label}, with a prefix`, h: { magic, prefix: 'pre' } },
])

const cksums: Variant[] = (
  [
    ['7 digits and a NUL', s => octal(s, 8)],
    ['7 digits and a space', s => octal(s, 8).slice(0, 7) + ' '],
    ['a space first', s => ' ' + octal(s, 7)],
    ['two spaces last', s => octal(s, 7).slice(0, 6) + '  '],
    ['short', s => s.toString(8) + '\0'],
    ['a letter after the digits', s => octal(s, 7).slice(0, 6) + 'x '],
    ['0xff after the digits', s => octal(s, 7).slice(0, 6) + '\xff '],
    ['a tab after the digits', s => octal(s, 7).slice(0, 6) + '\t '],
    ['a letter after the NUL', s => octal(s, 7) + 'x'],
    ['a digit after the space', s => octal(s, 7).slice(0, 6) + ' 0'],
    ['8 digits', s => octal(s, 9).slice(0, 8)],
    ['wrong', s => octal(s + 1, 7) + ' '],
  ] as [string, (s: number, signed: number) => string][]
)
  .map(([label, cksum]): Variant => ({
    label: `checksum: ${label}`,
    h: { cksum },
  }))
  .concat({
    label: 'checksum: the signed sum, with a base-256 mode',
    h: {
      mode: base256(0x80, 0o644, 8),
      cksum: (_, signed) => octal(signed, 7) + ' ',
    },
  })

const layouts: Variant[] = [
  {
    label: 'one null block before the last entry',
    gap: new Uint8Array(512),
  },
  {
    label: 'a block that is not a header before the last entry',
    gap: new Uint8Array(512).fill(0xff),
  },
  { label: 'no end blocks', end: new Uint8Array(0) },
  { label: 'one end block', end: new Uint8Array(512) },
]

// `used` extents of a GNU sparse map, each with an offset and a
// length.
const extents = (used: number) =>
  Array.from({ length: used }, (_, i) => octal(i * 512, 12) + octal(8, 12))
    .join('')
    .padEnd(96, '\0')
// The sparse fields of a header. `first` is the 4 extents.
const sparseFields = (first: string, flag: string) =>
  first + flag + octal(1 << 20, 12)
// An extension block of a GNU sparse header.
const extBlock = (used: number, more: boolean) => {
  const b = new Uint8Array(512)
  b.set(bytes(extents(used)))
  b[504] = more ? 1 : 0
  return b
}

const sparseMaps: [string, string, string, Uint8Array?][] = [
  ['4 extents, no extension', extents(4), '\0'],
  [
    '4 extents, one extension block',
    extents(4),
    '\x01',
    extBlock(1, false),
  ],
  ['4 extents, the flag "1"', extents(4), '1', extBlock(1, false)],
  ['4 extents, the flag 0x80', extents(4), '\x80', extBlock(1, false)],
  [
    '4 extents, two full extension blocks',
    extents(4),
    '\x01',
    cat(extBlock(21, true), extBlock(21, false)),
  ],
  [
    '4 extents, an extension block that is not full, then one more',
    extents(4),
    '\x01',
    cat(extBlock(1, true), extBlock(1, false)),
  ],
  [
    '1 extent, one extension block',
    extents(1),
    '\x01',
    extBlock(1, false),
  ],
  [
    'no extent, one extension block',
    '\0'.repeat(96),
    '\x01',
    extBlock(1, false),
  ],
  [
    'no first offset, one extension block',
    '\0'.repeat(12) + extents(4).slice(12),
    '\x01',
    extBlock(1, false),
  ],
  [
    'no first length, one extension block',
    extents(4).slice(0, 12) + '\0'.repeat(12) + extents(4).slice(24),
    '\x01',
    extBlock(1, false),
  ],
]
// Each map alone, in a GNU sparse header, and in a header whose type
// and magic come from the other variants.
const sparses: Variant[] = sparseMaps.flatMap(
  ([label, first, flag, ext]) => {
    const sparse = sparseFields(first, flag)
    return [
      {
        label: `sparse entry: ${label}`,
        h: { type: 'S', magic: 'ustar  \0', sparse },
        ext,
      },
      { label: `sparse fields: ${label}`, h: { sparse }, ext },
    ]
  },
)

// GNU sparse fields in a PAX header. With format 1.0, the body
// starts with a block that has the map. No valid case has a
// `GNU.sparse.name`: this package gives the name of the header for a
// sparse entry, and the other programs give the sparse name.
const paxRecs = (fields: [string, string][]) =>
  cat(...fields.map(([k, v]) => rec(`GNU.sparse.${k}`, v)))
const MAP = pad(bytes(`1\n0\n${N}\n`))
const v10: [string, string][] = [
  ['major', '1'],
  ['minor', '0'],
  ['realsize', String(N)],
]
const v01: [string, string][] = [
  ['size', String(N)],
  ['numblocks', '1'],
  ['map', `0,${N}`],
]
const v00: [string, string][] = [
  ['size', String(N)],
  ['numblocks', '1'],
  ['offset', '0'],
  ['numbytes', String(N)],
]
const withMap = { h: { size: octal(512 + N, 12) }, ext: MAP }
const paxSparses: Variant[] = (
  [
    ['format 1.0', v10, withMap],
    ['format 0.1', v01],
    ['format 0.0', v00],
    ['realsize', [['realsize', String(N)]], { zero: true }],
    ['size', [['size', String(N)]], { zero: true }],
    [
      'format 1.0 and a size',
      [...v10, ['size', String(512 + N)]],
      { h: { size: octal(512, 12) }, ext: MAP },
    ],
    ['major 2', [['major', '2'], ...v10.slice(1)], withMap],
    [
      'minor 1',
      [...v10.slice(0, 1), ['minor', '1'], ...v10.slice(2)],
      withMap,
    ],
    [
      'format 0.1, two numblocks',
      [...v01, ['numblocks', '1']],
      { zero: true },
    ],
    ['format 0.1 with no map', v01.slice(0, 2), { zero: true }],
    ['format 0.0 and a map', [...v00, ['map', `0,${N}`]], { zero: true }],
    ['name', [['name', 'renamed']]],
  ] as [string, [string, string][], Partial<Variant>?][]
).flatMap(([label, fields, v]) => [
  {
    label: `PAX sparse: ${label}`,
    meta: paxEntry(paxRecs(fields)),
    ...v,
  },
  {
    label: `PAX sparse: ${label}, and a PAX size`,
    meta: paxEntry(cat(rec('size', '0'), paxRecs(fields))),
    ...v,
  },
  {
    label: `PAX sparse: ${label}, in a global header`,
    meta: paxEntry(paxRecs(fields), 'g'),
    ...v,
  },
])

const dimensions = [
  [...metas, ...paxSparses],
  sizes,
  types,
  numbers,
  magics,
  cksums,
  layouts,
  sparses,
]

type Case = { label: string; data: Uint8Array }

const build = (variants: Variant[]): Case => {
  const v: Variant = Object.assign({}, ...variants)
  const alone = variants.length === 1
  const h: Raw = {
    name: 'carrier',
    size: alone && v.zero ? octal(0, 12) : octal(N, 12),
    ...Object.assign({}, ...variants.map(v => v.h)),
  }
  return {
    label: variants.map(v => v.label).join(' + ') || 'no change',
    data: cat(
      entry({ name: 'first' }),
      v.meta ?? new Uint8Array(0),
      header(h),
      v.ext ?? new Uint8Array(0),
      HIDDEN,
      v.gap ?? new Uint8Array(0),
      entry({ name: 'last' }),
      v.end ?? new Uint8Array(1024),
    ),
  }
}

// mulberry32
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const seed = Number(process.env.TAR_DIFF_SEED ?? 1)
const count = Number(process.env.TAR_DIFF_COUNT ?? 150)

const cases: Case[] = [build([])]
for (const d of dimensions) for (const v of d) cases.push(build([v]))
const rand = random(seed)
// The archives of more than 1 MiB are only in the cases above.
const small = dimensions.map(d =>
  d.filter(v => !v.meta || v.meta.length < 100000),
)
for (let i = 0; i < count; i++) {
  const picked: Variant[] = []
  for (const d of small) {
    if (rand() < 0.4)
      picked.push(d[Math.floor(rand() * d.length)] as Variant)
  }
  if (picked.length > 1) cases.push(build(picked))
}

type Listing = { paths: string[]; clean: boolean }

const trim = (path: string) => path.replace(/\/+$/, '')

const ours = ({ data }: Case): Listing => {
  const paths: string[] = []
  let clean = true
  const parser = new Parser({ onwarn: () => (clean = false) })
  parser.push(data)
  parser.end()
  try {
    for (let ev; (ev = parser.next());) {
      if (ev.type === 'entry') paths.push(trim(ev.entry.path))
    }
  } catch {
    clean = false
  }
  return { paths, clean }
}

const run = (cmd: string, args: string[], input?: Uint8Array) =>
  spawnSync(cmd, args, { input, maxBuffer: 1 << 26 })

const version = (cmd: string) => {
  const res = run(cmd, ['--version'])
  return res.status === 0 ? String(res.stdout) : ''
}

// The version of the tool, and the function that lists each case.
type Tool = { version: string; list: () => Listing[] }

const tarTool = (name: RegExp): Tool | undefined => {
  const cmd = ['tar', 'bsdtar', 'gtar'].find(c => name.test(version(c)))
  return cmd === undefined
    ? undefined
    : {
        version: version(cmd),
        list: () =>
          cases.map(({ data }) => {
            const res = run(cmd, ['-tf', '-'], data)
            return {
              paths: String(res.stdout)
                .split('\n')
                .filter(Boolean)
                .map(trim),
              clean: res.status === 0 && res.stderr.length === 0,
            }
          }),
      }
}

// `tarfile` stops with no error at a header that it cannot read. The
// listing is clean only if it stopped at a null block or at the end
// of the file.
const PYTHON = `
import json, sys, tarfile
for f in sys.argv[1:]:
    paths = []
    clean = True
    try:
        with tarfile.open(f, 'r:') as t:
            for m in t:
                paths.append(m.name)
            end = t.offset
        with open(f, 'rb') as fh:
            fh.seek(end)
            clean = not any(fh.read(512))
    except Exception:
        clean = False
    print(json.dumps({'paths': paths, 'clean': clean}))
`

const python = (): Tool | undefined => {
  const cmd = ['python3', 'python'].find(c => /Python 3/.test(version(c)))
  return cmd === undefined
    ? undefined
    : {
        version: version(cmd),
        list: () => {
          const dir = testdir()
          const files = cases.map((c, i) => {
            const file = resolve(dir, `${i}.tar`)
            nodeFs.writeFileSync(file, c.data)
            return file
          })
          const res = run(cmd, ['-I', '-c', PYTHON, ...files])
          return String(res.stdout)
            .split('\n')
            .filter(Boolean)
            .map(line => {
              const { paths, clean } = JSON.parse(line) as Listing
              return { paths: paths.map(trim), clean }
            })
        },
      }
}

const tools: Record<string, () => Tool | undefined> = {
  bsdtar: () => tarTool(/bsdtar/),
  gnutar: () => tarTool(/GNU tar/),
  python,
}

const isSubsequence = (a: string[], b: string[]) => {
  let i = 0
  for (const p of b) if (p === a[i]) i++
  return i === a.length
}

const required = (process.env.TAR_DIFF_TOOLS ?? '').split(',')

// Cases where one tool is different from this package and from the
// two other tools.
const known: Record<string, RegExp | undefined> = {
  // bsdtar does not list a volume header. It reads type `A` as a
  // Solaris ACL for the next entry, and does not list it. It reads
  // the ACL only when it gets the next entry, so a bad ACL gives no
  // error if a null block is next.
  bsdtar: /type "V"|type "A".* one null block before the last entry/,
  // Python keeps the text after a NUL in a PAX path. After a GNU long
  // name entry with no body, it gives an entry with no name. It uses
  // the prefix after the GNU magic and after a magic that is not
  // `ustar`. It does not use the prefix of a GNU sparse entry.
  python:
    /a path with a NUL|size field: (0|all NUL|all spaces) \+ type "L"|magic: (GNU|none|capitals), with a prefix|type "S".* with a prefix/,
}

describe('the same entries as other tar programs', () => {
  const mine = cases.map(ours)

  test('an archive with no change', () => {
    assert.deepEqual(mine[0], {
      paths: ['first', 'carrier', 'last'],
      clean: true,
    })
  })

  for (const [name, find] of Object.entries(tools)) {
    const tool = isWindows ? undefined : find()
    const skip =
      !tool &&
      !required.includes(name) &&
      `${name} is not installed, or the system is Windows`
    test(name, { skip, timeout: 120000 }, () => {
      assert(tool, `${name} is required, and it is not installed`)
      const theirs = tool.list()
      assert.equal(theirs.length, cases.length)
      assert.deepEqual(theirs[0], mine[0])
      const failures: string[] = []
      cases.forEach(({ label }, i) => {
        const a = mine[i] as Listing
        const b = theirs[i] as Listing
        if (
          b.clean &&
          !known[name]?.test(label) &&
          (!isSubsequence(a.paths, b.paths) ||
            (a.clean && a.paths.length !== b.paths.length))
        ) {
          failures.push(`${label}: ${a.paths} (${name}: ${b.paths})`)
        }
      })
      // A failure shows the version of the tool.
      assert.deepEqual(
        failures.length ? [tool.version, ...failures] : [],
        [],
      )
    })
  }
})
