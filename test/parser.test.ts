import fs from 'node:fs'
import { basename, resolve } from 'node:path'
import { assert, describe, test } from 'ubqtest'
import { Header, type HeaderData } from '../src/header.js'
import type { ParserOptions } from '../src/options.js'
import { Parser, type ParseEvent } from '../src/parser.js'
import { EntryData } from '../src/read-entry.js'
import { Pax } from '../src/pax.js'
import {
  cat,
  chunked,
  ent,
  EOA,
  file,
  hdr,
  longLink,
  longPath,
  parse,
  pax,
  rec,
  type Warning,
} from './helpers.js'

const tardir = resolve(import.meta.dirname, './fixtures/tars')
const parsedir = resolve(import.meta.dirname, './fixtures/parse')

// The fixtures in test/fixtures/parse hold more types of events than
// the parser has. This maps them to the events of the parser.
describe('fixtures', () => {
  type Old = [string, ...unknown[]]
  const fromOld = (events: Old[]): Old[] =>
    events.flatMap((ev): Old[] => {
      const [type, data] = ev
      if (type === 'entry' || type === 'ignoredEntry') {
        const { meta, ...entry } = data as Record<string, unknown>
        // This parser has no event for a meta entry.
        return meta ? [] : [[type, entry]]
      }
      return type === 'meta' || type === 'nullBlock' || type === 'eof'
        ? []
        : [ev]
    })

  const run = (chunks: readonly Uint8Array[], opt: ParserOptions) => {
    const events: Old[] = []
    const p = new Parser({
      ...opt,
      onwarn: (code, message) => events.push(['warn', code, message]),
    })
    const drain = () => {
      for (;;) {
        let ev: ParseEvent | undefined
        try {
          ev = p.next()
        } catch (er) {
          // Strict mode, where the parser continues after the error,
          // or an error that stops the archive.
          const { message, code } = er as Error & { code: string }
          events.push(['error', { message, code }])
          continue
        }
        if (!ev) return
        if (ev.type === 'entry') {
          events.push([
            ev.entry.ignore ? 'ignoredEntry' : 'entry',
            ev.entry,
          ])
        } else if (ev.type === 'end') events.push(['end'])
      }
    }
    for (const chunk of chunks) {
      p.push(chunk)
      drain()
    }
    p.end()
    drain()
    return events
  }

  for (const f of fs.readdirSync(tardir)) {
    const data = new Uint8Array(fs.readFileSync(resolve(tardir, f)))
    for (const maxMeta of [250, undefined]) {
      for (const strict of [true, false]) {
        for (const filter of [true, false]) {
          const o =
            (maxMeta ? '-meta-' + maxMeta : '') +
            (filter ? '-filter' : '') +
            (strict ? '-strict' : '')
          const name = basename(f, '.tar') + (o ? '-' + o : '') + '.json'
          const expect = fromOld(
            JSON.parse(
              fs.readFileSync(resolve(parsedir, name), 'utf8'),
              (k, v) =>
                /^[acm]time$/.test(k) && typeof v === 'string'
                  ? new Date(v)
                  : v,
            ),
          )
          const opt: ParserOptions = {
            maxMetaEntrySize: maxMeta,
            strict,
            filter: filter
              ? (_, entry) => entry.size % 2 !== 0
              : undefined,
          }
          for (const [how, chunks] of [
            ['all at once', [data]],
            ['one byte at a time', chunked(data, 1)],
            ['chunks of 1000 bytes', chunked(data, 1000)],
          ] as const) {
            test(`${name} ${how}`, () => {
              assert.match<unknown>(run(chunks, opt), expect)
            })
          }
        }
      }
    }
  }
})

describe('events', () => {
  test('entry, body, entryEnd, end', () => {
    const p = new Parser()
    p.push(cat(file('a', 'hello'), file('empty'), EOA))
    const events: ParseEvent[] = []
    for (let ev; (ev = p.next());) events.push(ev)
    assert.match(events, [
      { type: 'entry', entry: { path: 'a', size: 5 } },
      { type: 'body', data: new Uint8Array(Buffer.from('hello')) },
      { type: 'entryEnd' },
      { type: 'entry', entry: { path: 'empty', size: 0 } },
      { type: 'entryEnd' },
      { type: 'end' },
    ])
    assert(events[0]?.type === 'entry')
    assert(events[0].entry instanceof EntryData)
    // No event after the end.
    assert.equal(p.next(), undefined)
    p.end()
    assert.equal(p.next(), undefined)
  })

  test('undefined means that more input is needed', () => {
    const p = new Parser()
    assert.equal(p.next(), undefined)
    const data = file('a', 'x'.repeat(600))
    p.push(data.subarray(0, 100))
    assert.equal(p.next(), undefined)
    p.push(data.subarray(100, 700))
    assert.match(p.next(), { type: 'entry', entry: { path: 'a' } })
    assert.match(p.next(), { type: 'body' })
    assert.equal(p.next(), undefined)
  })

  test('a body is a view into the input, not a copy', () => {
    const data = cat(file('a', 'x'.repeat(2000)), EOA)
    const p = new Parser()
    p.push(data.subarray(0, 1000))
    p.push(data.subarray(1000))
    const bodies: Uint8Array[] = []
    for (let ev; (ev = p.next());) {
      if (ev.type === 'body') bodies.push(ev.data)
    }
    assert.deepEqual(
      bodies.map(b => [b.buffer === data.buffer, b.byteOffset, b.length]),
      [
        [true, 512, 488],
        [true, 1000, 1512],
      ],
    )
  })

  test('a chunk that is all body is the same object', () => {
    const data = file('a', 'x'.repeat(1024))
    const chunk = data.slice(512, 1536)
    const p = new Parser()
    p.push(data.subarray(0, 512))
    p.push(chunk)
    assert.match(p.next(), { type: 'entry' })
    const ev = p.next()
    assert(ev?.type === 'body')
    assert.equal(ev.data, chunk)
    assert.deepEqual(p.next(), { type: 'entryEnd' })
  })

  test('the padding of a body can come in a later chunk', () => {
    const data = cat(file('a', 'abc'), file('b'), EOA)
    for (const size of [1, 513, 515, 516, 700]) {
      const { found } = parse(chunked(data, size))
      assert.match(
        found,
        [
          { entry: { path: 'a' }, body: 'abc', ended: true },
          { entry: { path: 'b' }, body: '', ended: true },
        ],
        `size ${size}`,
      )
    }
  })

  test('an ignored entry has an entry event only', () => {
    const { found, ignored } = parse(
      [
        cat(
          file('skip', 'body'),
          file('skip-empty'),
          file('keep', 'k'),
          EOA,
        ),
      ],
      { filter: path => !path.startsWith('skip') },
    )
    assert.match(found, [{ entry: { path: 'keep' }, body: 'k' }])
    assert.match(ignored, [
      { path: 'skip', ignore: true },
      { path: 'skip-empty', ignore: true },
    ])
  })

  test('an unsupported type is ignored, with no call of the filter', () => {
    const block = hdr({ path: 'weird', type: 'File', size: 3 })
    block[156] = '9'.charCodeAt(0)
    new Header(new Header(block)).encode(block)
    block[156] = '9'.charCodeAt(0)
    // write the checksum again for the new type
    block.fill(0x20, 148, 156)
    const sum = block.reduce((a, b) => a + b, 0)
    block.set(Buffer.from(sum.toString(8).padStart(6, '0') + '\0 '), 148)
    const seen: string[] = []
    const { found, ignored } = parse(
      [cat(block, new Uint8Array(512), file('f'), EOA)],
      { filter: path => !!seen.push(path) },
    )
    assert.match(ignored, [{ path: 'weird', type: 'Unsupported' }])
    assert.match(found, [{ entry: { path: 'f' } }])
    assert.deepEqual(seen, ['f'])
  })

  test('a header with an empty size field has no body', () => {
    const { found } = parse([
      cat(
        hdr({ path: 'a', type: 'File', size: undefined }),
        file('b'),
        EOA,
      ),
    ])
    assert.match(found, [
      { entry: { path: 'a', size: 0, header: { size: 0 } } },
      { entry: { path: 'b' } },
    ])
  })

  test('the filter gets the path and the entry', () => {
    const calls: [string, string][] = []
    parse([cat(file('a'), ent({ path: 'd/', type: 'Directory' }), EOA)], {
      filter: (path, entry) => !!calls.push([path, entry.type]),
    })
    assert.deepEqual(calls, [
      ['a', 'File'],
      ['d/', 'Directory'],
    ])
  })

  test('platform win32 changes backslashes in paths', () => {
    const data = cat(
      ent({ path: 'a\\l', type: 'SymbolicLink', linkpath: 'b\\c' }),
      pax([
        ['path', 'p\\q'],
        ['linkpath', 'r\\s'],
      ]),
      ent({ path: 'x', type: 'SymbolicLink', linkpath: 'y' }),
      EOA,
    )
    assert.match(parse([data], { platform: 'win32' }).entries, [
      { path: 'a/l', linkpath: 'b/c' },
      { path: 'p/q', linkpath: 'r/s' },
    ])
    assert.match(parse([data]).entries, [
      { path: 'a\\l', linkpath: 'b\\c' },
      { path: 'p\\q', linkpath: 'r\\s' },
    ])
  })

  test('the caller can make the entry objects', () => {
    class MyEntry extends EntryData {
      mine = true
    }
    const p = new Parser<MyEntry>(
      { filter: (_, entry) => entry.mine },
      (header, ex, gex) => new MyEntry(header, ex, gex),
    )
    p.push(file('a'))
    const ev = p.next()
    assert(ev?.type === 'entry')
    assert(ev.entry instanceof MyEntry)
    assert.equal(ev.entry.ignore, false)
  })
})

describe('position', () => {
  test('is the end of the last complete entry', () => {
    const data = cat(file('a', 'abc'), file('b'), file('c', 'x'), EOA)
    const p = new Parser()
    const at: [string, number][] = []
    const drain = () => {
      for (let ev; (ev = p.next());) at.push([ev.type, p.position])
    }
    for (const chunk of chunked(data, 512)) {
      p.push(chunk)
      drain()
    }
    assert.deepEqual(at, [
      ['entry', 0],
      ['body', 1024],
      ['entryEnd', 1024],
      ['entry', 1536],
      ['entryEnd', 1536],
      ['entry', 1536],
      ['body', 2560],
      ['entryEnd', 2560],
      ['end', 2560],
    ])
  })

  test('a meta entry with no file entry after it does not count', () => {
    const data = cat(file('a'), longPath('c'), pax([['uid', '7']]))
    const { parser, paths } = parse([data])
    assert.deepEqual(paths, ['a'])
    assert.equal(parser.position, 512)
  })

  test('an ignored entry and an invalid block', () => {
    const bad = file('bad')
    bad[0] = 0x7a
    const data = cat(file('skip', 'body'), bad, file('skip'), EOA)
    const { parser, warnings } = parse([data], { filter: () => false })
    assert.deepEqual(warnings, [['TAR_ENTRY_INVALID', 'checksum failure']])
    assert.equal(parser.position, 2048)
  })

  test('a truncated entry does not count', () => {
    const data = cat(file('a'), file('b', 'x'.repeat(600)))
    const { parser } = parse([data.subarray(0, 1100)])
    assert.equal(parser.position, 512)
  })
})

describe('skipBody', () => {
  const data = cat(file('a', 'x'.repeat(2000)), file('b', 'y'), EOA)
  const types = (p: Parser) => {
    const found: string[] = []
    for (let ev; (ev = p.next());) found.push(ev.type)
    return found
  }

  test('the caller skips the rest of a body', () => {
    const p = new Parser()
    p.push(data.subarray(0, 1024))
    // The parser has input that it did not parse.
    assert.equal(p.bodyRemain, 0)
    assert.equal(p.next()?.type, 'entry')
    assert.equal(p.bodyRemain, 0)
    assert.deepEqual(types(p), ['body'])
    assert.equal(p.bodyRemain, 1536)
    p.skipBody()
    assert.equal(p.bodyRemain, 0)
    assert.equal(p.offset, 2560)
    assert.equal(p.position, 2560)
    p.push(data.subarray(2560))
    assert.equal(p.bodyRemain, 0)
    assert.deepEqual(types(p), [
      'entryEnd',
      'entry',
      'body',
      'entryEnd',
      'end',
    ])
  })

  test('an ignored entry has no end event', () => {
    const p = new Parser({ filter: path => path === 'b' })
    p.push(data.subarray(0, 1024))
    assert.deepEqual(types(p), ['entry'])
    assert.equal(p.bodyRemain, 1536)
    p.skipBody()
    p.push(data.subarray(2560))
    assert.deepEqual(types(p), ['entry', 'body', 'entryEnd', 'end'])
    assert.equal(p.position, 3584)
  })

  test('the body of a PAX header cannot be skipped', () => {
    const p = new Parser()
    p.push(pax([['path', 'p'.repeat(600)]]).subarray(0, 1024))
    assert.deepEqual(types(p), [])
    assert.equal(p.bodyRemain, 0)
  })

  test('a truncated body after a skip of no bytes', () => {
    const warnings: Warning[] = []
    const p = new Parser({ onwarn: (c, m) => warnings.push([c, m]) })
    p.push(data.subarray(0, 1124))
    assert.deepEqual(types(p), ['entry', 'body'])
    assert.equal(p.bodyRemain, 1436)
    p.end()
    assert.deepEqual(types(p), ['entryEnd', 'end'])
    assert.deepEqual(warnings, [
      [
        'TAR_BAD_ARCHIVE',
        'Truncated input (needed 1536 more bytes, only 100 available)',
      ],
    ])
  })
})

describe('end of the archive', () => {
  test('data after the end is dropped, and not kept', () => {
    const p = new Parser()
    p.push(cat(file('f'), EOA, file('after')))
    const types: string[] = []
    for (let ev; (ev = p.next());) types.push(ev.type)
    assert.deepEqual(types, ['entry', 'entryEnd', 'end'])
    const filler = new Uint8Array(64 * 1024).fill(1)
    for (let i = 0; i < 16; i++) {
      p.push(filler)
      assert.equal(p.next(), undefined)
    }
    p.end()
    assert.equal(p.next(), undefined)
  })

  test('the end event comes with no call of end()', () => {
    const { ends, paths } = parse([cat(file('f'), EOA)])
    assert.equal(ends, 1)
    assert.deepEqual(paths, ['f'])
    const p = new Parser()
    p.push(cat(file('f'), EOA))
    const types: string[] = []
    for (let ev; (ev = p.next());) types.push(ev.type)
    assert.deepEqual(types, ['entry', 'entryEnd', 'end'])
  })

  test('an end marker that is in two chunks', () => {
    const data = cat(file('f'), EOA, file('after'))
    for (const size of [1, 700, 1000]) {
      const { paths, warnings } = parse(chunked(data, size))
      assert.deepEqual(paths, ['f'], `size ${size}`)
      assert.deepEqual(warnings, [])
    }
  })

  test('an archive with only an end marker has a warning', () => {
    const { warnings, ends } = parse([EOA])
    assert.deepEqual(warnings, [
      ['TAR_BAD_ARCHIVE', 'Unrecognized archive format'],
    ])
    assert.equal(ends, 1)
  })

  test('input after end() is dropped', () => {
    const p = new Parser()
    p.push(file('a'))
    p.end()
    p.push(file('b'))
    const paths: string[] = []
    for (let ev; (ev = p.next());) {
      if (ev.type === 'entry') paths.push(ev.entry.path)
    }
    assert.deepEqual(paths, ['a'])
  })
})

describe('a null block is the end of the archive', () => {
  // bsdtar stops at the first null block. An entry after it is not
  // in the archive, with or without a second null block.
  const first = file('index.js', 'first\n')
  const hidden = file('index.js', 'second\n')
  const one = new Uint8Array(512)
  const cases: [string, Uint8Array][] = [
    ['an entry after one null block', cat(first, one, hidden, EOA)],
    ['an entry after two null blocks', cat(first, EOA, hidden, EOA)],
    ['one null block at the end of the input', cat(first, one)],
    [
      'a block that is not a header after it',
      cat(first, one, hidden.fill(0x7a, 0, 8)),
    ],
  ]
  for (const [name, data] of cases) {
    for (const strict of [false, true]) {
      test(`${name}${strict ? ', strict' : ''}`, () => {
        const { found, warnings } = parse([data], { strict })
        assert.match(found, [
          { entry: { path: 'index.js', size: 6 }, body: 'first\n' },
        ])
        assert.deepEqual(warnings, [])
      })
    }
  }

  test('a null block before each entry is not an archive', () => {
    const { warnings, paths } = parse([cat(one, file('f'), EOA)])
    assert.deepEqual(warnings, [
      ['TAR_BAD_ARCHIVE', 'Unrecognized archive format'],
    ])
    assert.deepEqual(paths, [])
  })
})

describe('truncated input', () => {
  const data = cat(
    ent({ path: 'foo/', type: 'Directory' }),
    hdr({ path: 'foo/bar', type: 'File', size: 18 }),
  )
  const message = (need: number, have: number) =>
    `Truncated input (needed ${need} more bytes, only ${have} available)`

  test('at a block boundary', () => {
    const { warnings, found } = parse([data])
    assert.deepEqual(warnings, [['TAR_BAD_ARCHIVE', message(512, 0)]])
    assert.match(found, [
      { entry: { path: 'foo/' }, ended: true },
      { entry: { path: 'foo/bar' }, body: '', ended: true },
    ])
  })

  test('in the middle of a block', () => {
    const tail = new Uint8Array(Buffer.from('not a full block'))
    const { warnings, found, ends } = parse([data, tail])
    assert.deepEqual(warnings, [['TAR_BAD_ARCHIVE', message(512, 16)]])
    assert.match(found[1], { body: 'not a full block', ended: true })
    assert.equal(ends, 1)
  })

  test('the numbers do not depend on the chunks', () => {
    const big = cat(
      hdr({ path: 'big', type: 'File', size: 2048 }),
      new Uint8Array(1000).fill(0x61),
    )
    // The body has one complete block, and 488 bytes of the next
    // block. The body needs 1536 bytes from the start of that block.
    for (const cuts of [
      [],
      [512],
      [1024],
      [612, 1112],
      [1112, 1212],
      [600, 1100],
      [100, 700, 701, 1300],
    ]) {
      const chunks = [...cuts, big.length].map((end, i) =>
        big.subarray(cuts[i - 1] ?? 0, end),
      )
      assert.deepEqual(
        parse(chunks).warnings,
        [['TAR_BAD_ARCHIVE', message(1536, 488)]],
        `cuts ${cuts}`,
      )
    }
  })

  test('a body that ends at a block boundary, in small chunks', () => {
    const big = cat(
      hdr({ path: 'big', type: 'File', size: 2048 }),
      new Uint8Array(1024),
    )
    assert.deepEqual(parse(chunked(big, 100)).warnings, [
      ['TAR_BAD_ARCHIVE', message(1024, 0)],
    ])
  })

  test('in strict mode, the entry ends after the error', () => {
    const p = new Parser({ strict: true })
    p.push(data)
    p.end()
    const types: string[] = []
    for (let i = 0; i < 3; i++) types.push(String(p.next()?.type))
    assert.deepEqual(types, ['entry', 'entryEnd', 'entry'])
    types.length = 0
    assert.throws(() => p.next(), {
      message: /^TAR_BAD_ARCHIVE: Truncated/,
    })
    for (let i = 0; i < 3; i++) types.push(String(p.next()?.type))
    assert.deepEqual(types, ['entryEnd', 'end', 'undefined'])
  })

  test('the warning has the entry and the header', () => {
    const data: unknown[] = []
    const p = new Parser({ onwarn: (_c, _m, d) => data.push(d) })
    p.push(hdr({ path: 'f', type: 'File', size: 5 }))
    p.end()
    while (p.next());
    assert.match(data, [
      {
        entry: { path: 'f' },
        header: { path: 'f' },
        tarCode: 'TAR_BAD_ARCHIVE',
        code: 'TAR_BAD_ARCHIVE',
      },
    ])
  })

  test('in a meta entry', () => {
    const meta = pax([['path', 'long']])
    const { warnings, found } = parse([
      cat(file('a'), meta.subarray(0, 520)),
    ])
    assert.deepEqual(warnings, [['TAR_BAD_ARCHIVE', message(512, 8)]])
    assert.equal(found.length, 1)
  })

  test('in an ignored entry', () => {
    const { warnings, found } = parse(
      [hdr({ path: 'f', type: 'File', size: 5 })],
      { filter: () => false },
    )
    assert.deepEqual(warnings, [['TAR_BAD_ARCHIVE', message(512, 0)]])
    assert.deepEqual(found, [])
  })

  test('a part of a header block at the end is dropped', () => {
    const { warnings, paths } = parse([
      cat(file('a'), file('b').subarray(0, 100)),
    ])
    assert.deepEqual(warnings, [])
    assert.deepEqual(paths, ['a'])
  })
})

describe('bad archives', () => {
  const unrecognized: Warning = [
    'TAR_BAD_ARCHIVE',
    'Unrecognized archive format',
  ]

  test('data that is not tar', () => {
    const { warnings, found, ends } = parse([
      new Uint8Array(fs.readFileSync(import.meta.filename)),
    ])
    assert.deepEqual(warnings.pop(), unrecognized)
    assert.deepEqual(found, [])
    assert.equal(ends, 1)
  })

  test('no data', () => {
    assert.deepEqual(parse([]).warnings, [unrecognized])
  })

  test('less than one block', () => {
    assert.deepEqual(parse([new Uint8Array(100)]).warnings, [unrecognized])
  })

  test('in strict mode, the end event comes after the error', () => {
    const p = new Parser({ strict: true })
    p.end()
    assert.throws(() => p.next(), {
      message: 'TAR_BAD_ARCHIVE: Unrecognized archive format',
      code: 'TAR_BAD_ARCHIVE',
      tarCode: 'TAR_BAD_ARCHIVE',
    })
    assert.deepEqual(p.next(), { type: 'end' })
    assert.equal(p.next(), undefined)
  })

  test('a number field that is not valid has no value', () => {
    const block = hdr({ path: 'path', type: 'File', size: 1 })
    block.set([0x81, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 100)
    assert.equal(new Header(block).mode, undefined)
    // The checksum is not valid after the change.
    const { warnings, found } = parse([cat(block, file('next'), EOA)])
    assert.deepEqual(warnings, [['TAR_ENTRY_INVALID', 'checksum failure']])
    assert.match(found, [{ entry: { path: 'next' } }])
  })

  // Set the checksum of a header block again after a change to it.
  const resum = (b: Uint8Array) => {
    b.fill(0x20, 148, 156)
    const sum = b.reduce((a, c) => a + c, 0)
    b.set(Buffer.from(sum.toString(8).padStart(6, '0') + '\0 '), 148)
    return b
  }
  // A header with an empty name field.
  const noName = (h: HeaderData) => {
    const b = hdr({ path: 'x', ...h })
    b[0] = 0
    return resum(b)
  }

  for (const [name, block, message] of [
    [
      'a bad checksum',
      (b => ((b[0] = 0x7a), b))(file('f')),
      'checksum failure',
    ],
    ['no path', noName({ type: 'File' }), 'path is required'],
    [
      'a link with no linkpath',
      hdr({ path: 'l', type: 'SymbolicLink' }),
      'linkpath required',
    ],
  ] as const) {
    test(`${name} is a warning, and the next entry is read`, () => {
      const data = cat(file('before'), block, file('after'), EOA)
      const { warnings, paths } = parse([data])
      assert.deepEqual(warnings, [['TAR_ENTRY_INVALID', message]])
      assert.deepEqual(paths, ['before', 'after'])
      assert.throws(() => parse([data], { strict: true }), {
        message: `TAR_ENTRY_INVALID: ${message}`,
        tarCode: 'TAR_ENTRY_INVALID',
      })
    })
  }

  // GHSA-qm2x-gh7j-rqqf. Other tar programs read each of these
  // archives as the entries that the test expects.
  describe('the same entries as other tar programs', () => {
    // 1024 bytes that are a valid entry, if read as headers.
    const inner = file('h', 'H'.repeat(512))
    const body = Buffer.from(inner).toString()

    test('the link name of a file is not used', () => {
      const data = cat(
        ent({ path: 'a', type: 'File', linkpath: 'x' }, inner),
        file('b', 'B'),
        EOA,
      )
      for (const chunks of [
        [data],
        chunked(data, 1),
        chunked(data, 513),
      ]) {
        const { warnings, found } = parse(chunks)
        assert.deepEqual(warnings, [])
        assert.match(found, [
          { entry: { path: 'a', linkpath: undefined }, body },
          { entry: { path: 'b' }, body: 'B' },
        ])
        assert.equal(found.length, 2)
      }
    })

    test('the link name of a directory is not used', () => {
      const { warnings, found } = parse([
        cat(
          pax([['path', 'P']]),
          ent({ path: 'd/', type: 'Directory', linkpath: 'x' }),
          file('P/child', 'C'),
          EOA,
        ),
      ])
      assert.deepEqual(warnings, [])
      assert.match(found, [
        { entry: { path: 'P', type: 'Directory', linkpath: undefined } },
        { entry: { path: 'P/child', type: 'File' }, body: 'C' },
      ])
      assert.equal(found.length, 2)
    })

    test('a PAX path goes to a file that has a link name', () => {
      const { warnings, found } = parse([
        cat(
          pax([['path', 'P']]),
          ent({ path: 'f', type: 'File', linkpath: 'x' }),
          file('q', 'Q'),
          EOA,
        ),
      ])
      assert.deepEqual(warnings, [])
      assert.match(found, [
        { entry: { path: 'P', size: 0 }, body: '' },
        { entry: { path: 'q' }, body: 'Q' },
      ])
      assert.equal(found.length, 2)
    })

    test('a PAX linkpath on a file is not used', () => {
      const { warnings, entries } = parse([
        cat(pax([['linkpath', 'T']]), file('f'), EOA),
      ])
      assert.deepEqual(warnings, [])
      assert.match(entries, [{ path: 'f', linkpath: undefined }])
    })

    test('a GNU long name header can have a link name', () => {
      const { warnings, found } = parse([
        cat(
          ent(
            {
              path: '././@LongLink',
              type: 'NextFileHasLongPath',
              linkpath: 'x',
            },
            'long/name\0',
          ),
          file('f', 'F'),
          EOA,
        ),
      ])
      assert.deepEqual(warnings, [])
      assert.match(found, [{ entry: { path: 'long/name' }, body: 'F' }])
      assert.equal(found.length, 1)
    })

    test('a meta header can have an empty name', () => {
      const records = rec('path', 'named')
      const { warnings, paths } = parse([
        cat(
          noName({ type: 'ExtendedHeader', size: records.length }),
          records,
          new Uint8Array(512 - records.length),
          file('f'),
          EOA,
        ),
      ])
      assert.deepEqual(warnings, [])
      assert.deepEqual(paths, ['named'])
    })

    for (const [name, meta] of [
      ['a PAX header', pax([['linkpath', 'T']])],
      ['a GNU long link header', longLink('T')],
    ] as const) {
      test(`${name} gives the target of a link with no link name`, () => {
        const { warnings, found } = parse([
          cat(
            longPath('P'),
            meta,
            hdr({ path: 'l', type: 'SymbolicLink' }),
            file('q', 'Q'),
            EOA,
          ),
        ])
        assert.deepEqual(warnings, [])
        assert.match(found, [
          { entry: { path: 'P', type: 'SymbolicLink', linkpath: 'T' } },
          { entry: { path: 'q', type: 'File' }, body: 'Q' },
        ])
        assert.equal(found.length, 2)
      })
    }
  })

  describe('a refused header', () => {
    const inner = file('h', 'H'.repeat(512))
    const badSum = file('f')
    badSum[0] = 0x7a

    for (const [name, block, message] of [
      [
        'no path',
        noName({ type: 'File', size: 1024 }),
        'path is required',
      ],
    ] as const) {
      test(`${name}: the body is skipped`, () => {
        const data = cat(block, inner, file('q', 'Q'), EOA)
        for (const chunks of [
          [data],
          chunked(data, 1),
          chunked(data, 513),
        ]) {
          const { warnings, found } = parse(chunks)
          assert.deepEqual(warnings, [['TAR_ENTRY_INVALID', message]])
          assert.match(found, [{ entry: { path: 'q' }, body: 'Q' }])
          assert.equal(found.length, 1)
        }
        // In strict mode, the parser continues after the error.
        const p = new Parser({ strict: true })
        p.push(data)
        assert.throws(() => p.next(), { tarCode: 'TAR_ENTRY_INVALID' })
        assert.match(p.next(), { type: 'entry', entry: { path: 'q' } })
      })

      test(`${name}: only that header is not a valid archive`, () => {
        const { warnings, found } = parse([cat(block, inner, EOA)])
        assert.deepEqual(warnings, [
          ['TAR_ENTRY_INVALID', message],
          ['TAR_BAD_ARCHIVE', 'Unrecognized archive format'],
        ])
        assert.equal(found.length, 0)
      })
    }

    // A pending name of the other kind is used. The names of the
    // same kind would make the first two headers valid.
    const paths = [pax([['path', 'P']]), longPath('P')]
    const links = [pax([['linkpath', 'T']]), longLink('T')]
    for (const [name, block, message, metas] of [
      [
        'a link with no linkpath',
        hdr({ path: 'l', type: 'SymbolicLink' }),
        'linkpath required',
        paths,
      ],
      ['no path', noName({ type: 'File' }), 'path is required', links],
      ['a bad checksum', badSum, 'checksum failure', [...paths, ...links]],
    ] as const) {
      test(`${name}: the next entry does not get the pending names`, () => {
        for (const meta of metas) {
          const { warnings, entries } = parse([
            cat(
              meta,
              block,
              hdr({ path: 'q', type: 'SymbolicLink', linkpath: 't' }),
              EOA,
            ),
          ])
          assert.deepEqual(warnings, [['TAR_ENTRY_INVALID', message]])
          assert.match(entries, [{ path: 'q', linkpath: 't' }])
          assert.equal(entries.length, 1)
        }
      })
    }
  })

  // A header with these bytes for the magic and the version, and a
  // prefix.
  const magic = (m: string, prefix = 'pre') => {
    const b = hdr({ path: 'c', type: 'File' })
    b.fill(0, 257, 265)
    b.set(Buffer.from(m), 257)
    b.set(Buffer.from(prefix), 345)
    return resum(b)
  }

  test('a directory with a size has no body', () => {
    const { entries, warnings } = parse([
      cat(
        hdr({ path: 'd/', type: 'Directory', size: 512 }),
        hdr({ path: 'e/', type: 'File' }),
        file('f'),
        EOA,
      ),
    ])
    assert.match(entries, [
      { path: 'd/', type: 'Directory', size: 0 },
      { path: 'e/', type: 'Directory', size: 0 },
      { path: 'f' },
    ])
    assert.deepEqual(warnings, [])
  })

  test('a GNU dump directory has a body', () => {
    const { paths, warnings } = parse([
      cat(
        ent({ path: 'd/', type: 'GNUDumpDir' }, file('hidden')),
        file('f'),
        EOA,
      ),
    ])
    assert.deepEqual(paths, ['d/', 'f'])
    assert.deepEqual(warnings, [])
  })

  describe('the prefix of a header', () => {
    const read = (m: string, prefix?: string) =>
      parse([cat(magic(m, prefix), EOA)])
    for (const version of ['00', '\0\0', '01', ' 0', '0 ', 'zz']) {
      test(`ustar version ${JSON.stringify(version)}: used`, () => {
        const { paths, warnings } = read('ustar\0' + version)
        assert.deepEqual(paths, ['pre/c'])
        assert.deepEqual(warnings, [])
      })
    }
    for (const m of ['ustar  \0', '', 'USTAR\x0000']) {
      test(`magic ${JSON.stringify(m)}: not used`, () => {
        const { paths, warnings } = read(m)
        assert.deepEqual(paths, ['c'])
        assert.deepEqual(warnings, [])
      })
    }
    test('an unknown ustar magic with no prefix is read', () => {
      const { paths, warnings } = read('ustar 00', '')
      assert.deepEqual(paths, ['c'])
      assert.deepEqual(warnings, [])
    })
  })

  test('bytes after the NUL of a GNU long name are not read', () => {
    const all = cat(
      ent(
        { path: 'l', type: 'NextFileHasLongPath', size: 7 },
        'run.js\0junk',
      ),
      file('a'),
      ent({ path: 'l', type: 'NextFileHasLongPath' }, 'x'.repeat(512)),
      file('b'),
      // A NUL after the size, and then other bytes.
      ent(
        { path: 'p', type: 'ExtendedHeader', size: 13 },
        cat(rec('comment', 'a'), Buffer.from('\0junk')),
      ),
      file('c'),
      EOA,
    )
    for (const chunks of [[all], chunked(all, 1), chunked(all, 513)]) {
      const p = new Parser({})
      const paths: string[] = []
      for (const chunk of [...chunks, undefined]) {
        if (chunk) p.push(chunk)
        else p.end()
        for (let ev; (ev = p.next());) {
          if (ev.type === 'entry') paths.push(ev.entry.path)
        }
      }
      assert.deepEqual(paths, ['run.js', 'x'.repeat(512), 'c'])
    }
  })

  describe('the parser cannot know the size or the name of an entry', () => {
    // A header with these bytes in the size field.
    const sized = (size: string | number[], h: HeaderData = {}) => {
      const b = hdr({ path: 'c', type: 'File', ...h })
      b.fill(0, 124, 136)
      b.set(typeof size === 'string' ? Buffer.from(size) : size, 124)
      return resum(b)
    }
    const big = 'n'.repeat(300)
    const cases: [name: string, data: Uint8Array, message: string][] = [
      [
        'a prefix after ustar and a space',
        magic('ustar 00'),
        'prefix with an unknown ustar magic',
      ],
      [
        'a prefix after a GNU magic with no NUL',
        magic('ustar  x'),
        'prefix with an unknown ustar magic',
      ],
      [
        'a PAX header that is too large',
        pax([['path', big]]),
        'ExtendedHeader entry larger than maxMetaEntrySize',
      ],
      [
        'a GNU long name that is too large',
        longPath(big),
        'NextFileHasLongPath entry larger than maxMetaEntrySize',
      ],
      [
        'a PAX record with no length',
        ent({ path: 'p', type: 'ExtendedHeader' }, 'path=a\n'),
        'invalid PAX record',
      ],
      [
        'a PAX record that is longer than the body',
        ent({ path: 'p', type: 'ExtendedHeader' }, '99 path=a\n'),
        'invalid PAX record',
      ],
      [
        'a PAX record with a length that is too short',
        ent({ path: 'p', type: 'ExtendedHeader' }, '3 path=a\n'),
        'invalid PAX record',
      ],
      [
        'a PAX record with no newline at its end',
        ent({ path: 'p', type: 'ExtendedHeader' }, '9 path=ab'),
        'invalid PAX record',
      ],
      [
        'a PAX record with no =',
        ent({ path: 'p', type: 'ExtendedHeader' }, '7 path\n'),
        'invalid PAX record',
      ],
      [
        'a PAX record with a space before the key',
        ent({ path: 'p', type: 'ExtendedHeader' }, '11  path=a\n'),
        'invalid PAX record',
      ],
      [
        'a PAX record with a tab before the key',
        ent({ path: 'p', type: 'ExtendedHeader' }, '11 \tpath=a\n'),
        'invalid PAX record',
      ],
      [
        'a bad record in a global PAX header',
        ent({ path: 'p', type: 'GlobalExtendedHeader' }, 'x'),
        'invalid PAX record',
      ],
      [
        'a PAX size with a sign',
        pax([['size', '+1']]),
        'invalid PAX size',
      ],
      [
        'a PAX size that is not a safe integer',
        pax([['size', '9'.repeat(30)]]),
        'invalid PAX size',
      ],
      [
        'two PAX headers',
        cat(pax([['uid', '7']]), pax([['path', 'second']])),
        'two ExtendedHeader entries for one entry',
      ],
      [
        'a PAX header of each type',
        cat(
          pax([['uid', '7']]),
          ent({ path: 'p', type: 'OldExtendedHeader' }, rec('uid', '8')),
        ),
        'two OldExtendedHeader entries for one entry',
      ],
      [
        'two GNU long paths',
        cat(longPath('one'), longPath('two')),
        'two NextFileHasLongPath entries for one entry',
      ],
      [
        'two GNU long linkpaths, with a PAX header between them',
        cat(longLink('one'), pax([['path', 'pax']]), longLink('two')),
        'two NextFileHasLongLinkpath entries for one entry',
      ],
      [
        'a GNU long path after a PAX header',
        cat(pax([['size', '0']]), longPath('long')),
        'NextFileHasLongPath entry after a PAX header',
      ],
      [
        'a GNU long linkpath after a PAX header',
        cat(pax([['linkpath', 'pax']]), longLink('gnu')),
        'NextFileHasLongLinkpath entry after a PAX header',
      ],
      [
        'a PAX path after a GNU long path',
        cat(longPath('gnu'), pax([['path', 'pax']])),
        'PAX name after a GNU long name',
      ],
      [
        'a PAX linkpath after a GNU long linkpath',
        cat(longLink('gnu'), pax([['linkpath', 'pax']])),
        'PAX name after a GNU long name',
      ],
      [
        'a PAX path with no value after a GNU long path',
        cat(longPath('gnu'), pax([['path', '']])),
        'PAX name after a GNU long name',
      ],
      [
        'a global PAX size',
        pax([['size', '0']], true),
        'size or path in a global PAX header',
      ],
      [
        'a global PAX path',
        pax([['path', 'evil']], true),
        'size or path in a global PAX header',
      ],
      [
        'a global PAX linkpath',
        pax([['linkpath', '../../etc/passwd']], true),
        'size or path in a global PAX header',
      ],
      // GHSA-7xf5-cm36-hcj7
      [
        'a GNU long path with text after its size',
        ent(
          { path: 'l', type: 'NextFileHasLongPath', size: 6 },
          'run.js.txt',
        ),
        'text after the size of a NextFileHasLongPath entry',
      ],
      [
        'a GNU long linkpath with text after its size',
        ent(
          { path: 'l', type: 'NextFileHasLongLinkpath', size: 6 },
          'target.txt',
        ),
        'text after the size of a NextFileHasLongLinkpath entry',
      ],
      [
        'a PAX header with a record after its size',
        ent(
          { path: 'p', type: 'ExtendedHeader', size: 13 },
          cat(rec('comment', 'a'), rec('size', '1024')),
        ),
        'text after the size of a ExtendedHeader entry',
      ],
      [
        'a global PAX header with text after its size',
        ent(
          { path: 'p', type: 'GlobalExtendedHeader', size: 13 },
          cat(rec('comment', 'a'), Buffer.from('x')),
        ),
        'text after the size of a GlobalExtendedHeader entry',
      ],
      ['a size with a letter', sized('2000x'), 'invalid size'],
      ['a size with a sign', sized('+2000'), 'invalid size'],
      ['a size with text after a NUL', sized('\x002000'), 'invalid size'],
      [
        'a base-256 size with a bad first byte',
        sized([0x81, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0]),
        'invalid size',
      ],
      [
        'a negative base-256 size',
        sized(Array.from({ length: 12 }, () => 0xff)),
        'invalid size',
      ],
      [
        'a symbolic link with a size',
        hdr({ path: 'l', type: 'SymbolicLink', linkpath: 't', size: 512 }),
        'SymbolicLink entry with a body',
      ],
      [
        'a symbolic link with a size and no target',
        hdr({ path: 'l', type: 'SymbolicLink', size: 512 }),
        'SymbolicLink entry with a body',
      ],
      [
        'a hard link with a PAX size',
        cat(
          pax([['size', '512']]),
          hdr({ path: 'l', type: 'Link', linkpath: 't' }),
        ),
        'Link entry with a body',
      ],
      [
        'a directory with a PAX size',
        cat(
          pax([['size', '512']]),
          hdr({ path: 'd/', type: 'Directory' }),
        ),
        'Directory entry with a body',
      ],
      [
        'a file with a size and a name that ends with a slash',
        hdr({ path: 'd/', type: 'File', size: 512 }),
        'entry with a body and a directory name',
      ],
      [
        'an old file with a size and a name that ends with a slash',
        hdr({ path: 'd/', type: 'OldFile', size: 512 }),
        'entry with a body and a directory name',
      ],
      [
        'a contiguous file with a size and a name that ends with a slash',
        hdr({ path: 'd/', type: 'ContiguousFile', size: 512 }),
        'entry with a body and a directory name',
      ],
      [
        'a file with a size and a PAX path that ends with a slash',
        cat(
          pax([['path', 'd/']]),
          hdr({ path: 'd', type: 'File', size: 512 }),
        ),
        'entry with a body and a directory name',
      ],
      [
        'a file with a size and a GNU long path that ends with a slash',
        cat(longPath('d/'), hdr({ path: 'd', type: 'File', size: 512 })),
        'entry with a body and a directory name',
      ],
    ]
    for (const [name, data, message] of cases) {
      test(name, () => {
        const all = cat(file('before'), data, file('after'), EOA)
        for (const strict of [false, true]) {
          for (const chunks of [
            [all],
            chunked(all, 1),
            chunked(all, 513),
          ]) {
            const p = new Parser({ strict, maxMetaEntrySize: 250 })
            const paths: string[] = []
            let error: unknown
            for (const chunk of [...chunks, undefined]) {
              if (chunk) p.push(chunk)
              else p.end()
              try {
                for (let ev; (ev = p.next());) {
                  if (ev.type === 'entry') paths.push(ev.entry.path)
                  assert.notEqual(ev.type, 'end')
                }
              } catch (er) {
                assert.equal(error, undefined)
                error = er
              }
            }
            assert.match<unknown>(error, {
              message: `TAR_BAD_ARCHIVE: ${message}`,
              code: 'TAR_BAD_ARCHIVE',
              tarCode: 'TAR_BAD_ARCHIVE',
              recoverable: false,
            })
            assert.deepEqual(paths, ['before'])
            assert.equal(p.next(), undefined)
          }
        }
      })
    }

    test('a size field with no digits is 0', () => {
      for (const size of ['', ' '.repeat(12), '        \0']) {
        const { paths, warnings } = parse([
          cat(sized(size), file('next'), EOA),
        ])
        assert.deepEqual(paths, ['c', 'next'])
        assert.deepEqual(warnings, [])
      }
    })

    test('a size field with spaces around the digits', () => {
      const { found, warnings } = parse([
        cat(sized('  1000  '), new Uint8Array(512), file('next'), EOA),
      ])
      assert.match(found, [
        { entry: { path: 'c', size: 512 } },
        { entry: { path: 'next' } },
      ])
      assert.deepEqual(warnings, [])
    })

    test('a NUL where a PAX record starts is the end of the records', () => {
      const { paths, warnings } = parse([
        ent(
          { path: 'p', type: 'ExtendedHeader' },
          cat(
            rec('path', 'named'),
            new Uint8Array(4),
            rec('path', 'later'),
          ),
        ),
        file('f'),
        EOA,
      ])
      assert.deepEqual(paths, ['named'])
      assert.deepEqual(warnings, [])
    })

    test('the size of a directory in the header is not used', () => {
      const { paths, warnings } = parse([
        hdr({ path: 'd/', type: 'Directory', size: 512 }),
        file('next'),
        EOA,
      ])
      assert.deepEqual(paths, ['d/', 'next'])
      assert.deepEqual(warnings, [])
    })

    test('a PAX size is used for an entry of an unknown type', () => {
      const { ignored, paths } = parse([
        pax([['size', '512']]),
        hdr({ path: 's', type: 'SolarisACL' }),
        file('hidden'),
        file('next'),
        EOA,
      ])
      assert.match(ignored, [{ path: 's', size: 512 }])
      assert.deepEqual(paths, ['next'])
    })
  })

  test('a PAX header can have a linkpath field', () => {
    const { warnings, paths } = parse([
      cat(
        ent(
          { path: 'PaxHeader/p', type: 'ExtendedHeader', linkpath: 'x' },
          rec('path', 'named'),
        ),
        file('f'),
        EOA,
      ),
    ])
    assert.deepEqual(warnings, [])
    assert.deepEqual(paths, ['named'])
  })

  test('an entry that the consumer marks invalid is not a valid entry', () => {
    // The consumer decides what is valid, as the extraction does.
    const run = (chunks: Uint8Array[], invalid = true) => {
      const warnings: string[] = []
      const p = new Parser({ onwarn: (_c, m) => warnings.push(m) })
      for (const chunk of chunks) p.push(chunk)
      p.end()
      for (let ev, first = true; (ev = p.next());) {
        if (ev.type === 'entry' && first) {
          ev.entry.invalid = invalid
          first = false
        }
      }
      return warnings
    }
    assert.deepEqual(run([file('/a/b/c', 'a'), EOA]), [
      'Unrecognized archive format',
    ])
    assert.deepEqual(
      run([
        file('/a/b/c', 'a'),
        ent({ path: 'd', type: 'Directory' }),
        EOA,
      ]),
      [],
    )
    // A truncated entry is valid, if the consumer does not refuse it.
    const truncated =
      'Truncated input (needed 512 more bytes, only 0 available)'
    const cut = [file('a', 'a').subarray(0, 512)]
    assert.deepEqual(run(cut, false), [truncated])
    assert.deepEqual(run(cut), [truncated, 'Unrecognized archive format'])
  })

  test('strict throws an error object as it is', () => {
    const p = new Parser({ strict: true, file: 'x.tar' })
    const er = new Error('yolo')
    assert.equal(
      assert.throws(() => p.warn('TAR_TEST', er), Error),
      er,
    )
    assert.match<unknown>(er, {
      tarCode: 'TAR_TEST',
      code: 'TAR_TEST',
      file: 'x.tar',
    })
  })

  test('onwarn gets the code, the message, and the data', () => {
    const calls: unknown[] = []
    const p = new Parser({
      file: 'x.tar',
      onwarn: (...args) => calls.push(args),
    })
    p.warn('TAR_TEST', 'this is fine')
    const er = Object.assign(new Error('with code'), { code: 'EWHAT' })
    p.warn('TAR_TEST', er, { more: 1 })
    assert.deepEqual(calls, [
      [
        'TAR_TEST',
        'this is fine',
        { file: 'x.tar', code: 'TAR_TEST', tarCode: 'TAR_TEST' },
      ],
      ['TAR_TEST', 'with code', er],
    ])
    assert.match<unknown>(er, {
      code: 'EWHAT',
      tarCode: 'TAR_TEST',
      more: 1,
    })
    // No onwarn function: the warning is dropped.
    new Parser().warn('TAR_TEST', 'dropped')
  })
})

// https://edera.dev/stories/tarmageddon
describe('tarmageddon', () => {
  const nested = file('one', '1')

  test('no pax, 2 entries', () => {
    const { entries } = parse([
      cat(hdr({ path: 'nested.tar' }), nested, EOA),
    ])
    assert.match(entries, [
      { size: 0, path: 'nested.tar' },
      { size: 1, path: 'one' },
    ])
  })

  test('with pax, 1 entry', () => {
    // The PAX size is the size of the body.
    const { entries } = parse([
      cat(
        new Pax({ path: 'nested.tar', size: nested.length }).encode(),
        hdr({ path: 'nested.tar', size: 0 }),
        nested,
      ),
    ])
    assert.equal(entries.length, 1)
    assert.match(entries, [{ size: 1024, path: 'nested.tar' }])
  })
})

describe('pending PAX fields apply to the next file entry only', () => {
  test('a local value wins over a global value', () => {
    const { entries } = parse([
      pax([['uid', '1']]),
      pax([['uid', '2']], true),
      file('f'),
      file('g'),
      EOA,
    ])
    assert.match(entries, [
      { path: 'f', uid: 1 },
      { path: 'g', uid: 2 },
    ])
  })

  test('a global uname and gname of 256 characters apply', () => {
    const name = 'a'.repeat(256)
    const { entries } = parse([
      pax(
        [
          ['uname', name],
          ['gname', name],
        ],
        true,
      ),
      file('f'),
      EOA,
    ])
    assert.match(entries, [{ path: 'f', uname: name, gname: name }])
  })

  // A command that writes the entries again writes the name for each
  // entry.
  test('a longer global uname or gname is an error (GHSA-9524-3r95-jqrp)', () => {
    for (const key of ['uname', 'gname']) {
      assert.throws(
        () => parse([pax([[key, 'a'.repeat(257)]], true), file('f'), EOA]),
        {
          message:
            'TAR_BAD_ARCHIVE: long uname or gname in a global PAX header',
          code: 'TAR_BAD_ARCHIVE',
        },
      )
    }
  })

  test('a local PAX header applies to one entry', () => {
    const { entries } = parse([
      pax([['path', 'renamed']]),
      file('f'),
      file('g'),
      EOA,
    ])
    assert.match(entries, [
      { path: 'renamed', extended: { path: 'renamed' } },
      { path: 'g', extended: undefined },
    ])
  })
})

describe('PAX records are framed by their length', () => {
  test('a newline in a value does not start a record', () => {
    const { paths } = parse([
      pax([['comment', 'x\n24 path=forged-name.txt']]),
      file('carrier.txt', 'DATA'),
      EOA,
    ])
    assert.deepEqual(paths, ['carrier.txt'])
  })

  test('a path with a newline survives encode and parse', () => {
    const path = 'é\n21 path=package.json\n'
    const body = new TextEncoder().encode(new Pax({ path }).encodeBody())
    assert.equal(Pax.parseBytes(body).path, path)
    assert.equal(Pax.parse(new Pax({ path }).encodeBody()).path, path)
  })

  test('the length counts bytes, also for bytes that are not UTF-8', () => {
    // As text, a record with an invalid sequence has a different
    // length.
    const { paths } = parse([
      pax([
        ['comment', new Uint8Array([0xff, 0xfe])],
        ['path', 'after-bad-bytes'],
      ]),
      file('f'),
      EOA,
    ])
    assert.deepEqual(paths, ['after-bad-bytes'])
  })

  test('a character that is in two chunks', () => {
    const data = cat(
      longPath('λ'),
      file('f'),
      pax([['path', 'Ω/é/日本']]),
      file('g'),
      EOA,
    )
    for (const size of [1, 3, 7, 512]) {
      const { paths } = parse(chunked(data, size))
      assert.deepEqual(paths, ['λ', 'Ω/é/日本'], `size ${size}`)
    }
    const gnu = cat(longPath('日本/λ'), file('f'), EOA)
    assert.deepEqual(parse(chunked(gnu, 1)).paths, ['日本/λ'])
  })
})

describe('a name that starts with U+FEFF keeps it', () => {
  const name = '\ufeffab'
  test('the name of a header', () => {
    assert.deepEqual(parse([file(name), EOA]).paths, [name])
  })
  test('a PAX path and linkpath', () => {
    const { entries } = parse([
      pax([
        ['path', name],
        ['linkpath', name],
      ]),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      EOA,
    ])
    assert.match(entries, [{ path: name, linkpath: name }])
  })
  test('a GNU long path and linkpath', () => {
    const { entries } = parse([
      longPath(name),
      longLink(name),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      EOA,
    ])
    assert.match(entries, [{ path: name, linkpath: name }])
  })
})

describe('a NUL ends a name, also before a line break', () => {
  for (const br of ['\n', '\r', ' ', ' ']) {
    const name = `a\0b${br}c\0d`
    const code = br.codePointAt(0)?.toString(16)
    test(`GNU long path, break U+${code}`, () => {
      assert.deepEqual(parse([longPath(name), file('f'), EOA]).paths, [
        'a',
      ])
    })
    test(`GNU long linkpath, break U+${code}`, () => {
      const { entries } = parse([
        longLink(name),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
        EOA,
      ])
      assert.match(entries, [{ path: 'l', linkpath: 'a' }])
    })
    test(`PAX path, break U+${code}`, () => {
      const { paths } = parse([pax([['path', name]]), file('f'), EOA])
      assert.deepEqual(paths, ['a'])
    })
    test(`ustar name, break U+${code}`, () => {
      const block = hdr({ path: 'f', type: 'File' })
      block.set(Buffer.from(name), 0)
      // write the checksum again for the new name
      block.fill(0x20, 148, 156)
      const sum = block.reduce((a, b) => a + b, 0)
      block.set(Buffer.from(sum.toString(8).padStart(6, '0') + '\0 '), 148)
      assert.deepEqual(parse([block, EOA]).paths, ['a'])
    })
  }

  test('a GNU long name with no NUL', () => {
    const { paths } = parse([
      ent(
        { path: '././@LongLink', type: 'NextFileHasLongPath' },
        'no-nul',
      ),
      file('f'),
      EOA,
    ])
    assert.deepEqual(paths, ['no-nul'])
  })
})

describe('PAX numbers are decimal digits only', () => {
  test('a size with a leading zero is decimal', () => {
    const { entries } = parse([
      pax([['size', '0512']]),
      hdr({ path: 'README.md', type: 'File' }),
      hdr({ path: 'cover', type: 'File' }),
      EOA,
    ])
    assert.equal(entries.length, 1)
    assert.match(entries, [{ path: 'README.md', size: 512 }])
  })

  for (const v of ['Infinity', '1e30', '-5', '1.5', 'abc', '0x10', '']) {
    test(`ignore uid=${JSON.stringify(v)}`, () => {
      const { entries } = parse([pax([['uid', v]]), file('f'), EOA])
      assert.match(entries, [{ path: 'f', uid: 501 }])
    })
  }

  test('ignore a time that is not a number', () => {
    const mtime = new Date('2001-02-03T04:05:06Z')
    const { entries } = parse([
      pax([['mtime', 'abc']]),
      ent({ path: 'f', type: 'File', mtime }),
      EOA,
    ])
    assert.match(entries, [{ path: 'f', mtime }])
  })
})

describe('a PAX header and a GNU long name for one entry', () => {
  const link = ent({ path: 'l', type: 'SymbolicLink', linkpath: 'hdr' })
  test('GNU long path, then PAX linkpath', () => {
    const { entries } = parse([
      longPath('gnu'),
      pax([['linkpath', 'pax']]),
      link,
      EOA,
    ])
    assert.match(entries, [{ path: 'gnu', linkpath: 'pax' }])
  })
  test('GNU long linkpath, then PAX path', () => {
    const { entries } = parse([
      longLink('gnu'),
      pax([['path', 'pax']]),
      link,
      EOA,
    ])
    assert.match(entries, [{ path: 'pax', linkpath: 'gnu' }])
  })
  test('GNU long path with a PAX header that has no path', () => {
    const { entries } = parse([
      longPath('gnu'),
      pax([['uid', '7']]),
      file('f'),
      EOA,
    ])
    assert.match(entries, [{ path: 'gnu', uid: 7 }])
  })
  test('GNU long path and GNU long linkpath for one entry', () => {
    const { entries } = parse([
      longLink('to'),
      longPath('from'),
      link,
      EOA,
    ])
    assert.match(entries, [{ path: 'from', linkpath: 'to' }])
  })
  // GNU tar, bsdtar, and Python do not read a name from this type.
  test('the old GNU long path type is not a long name', () => {
    const { paths, ignored } = parse([
      ent({ path: 'x', type: 'OldGnuLongPath' }, 'old-gnu\0'),
      ent({ path: 'x', type: 'OldExtendedHeader' }, rec('uid', '9')),
      file('f'),
      EOA,
    ])
    assert.match(ignored, [{ path: 'x', type: 'OldGnuLongPath' }])
    assert.deepEqual(paths, ['f'])
  })
})

describe('maxMetaEntrySize', () => {
  const name = 'n'.repeat(300)
  const data = cat(
    longPath(name),
    file('short'),
    pax([['path', name]]),
    file('s2'),
    EOA,
  )

  test('a meta entry that is too large stops the archive', () => {
    assert.throws(
      () => parse(chunked(data, 100), { maxMetaEntrySize: 250 }),
      {
        message:
          'TAR_BAD_ARCHIVE: NextFileHasLongPath entry larger than maxMetaEntrySize',
      },
    )
  })

  test('the default limit is 1 MiB', () => {
    assert.deepEqual(parse([data]).paths, [name, name])
    assert.equal(new Parser().maxMetaEntrySize, 1024 * 1024)
    const big = 'b'.repeat(1024 * 1024)
    assert.throws(() => parse([longPath(big), file('f'), EOA]), {
      tarCode: 'TAR_BAD_ARCHIVE',
    })
    assert.deepEqual(
      parse([longPath(big.slice(1)), file('f'), EOA]).paths,
      [big.slice(1)],
    )
  })

  test('a meta entry with no body changes nothing', () => {
    const { paths, warnings } = parse([
      hdr({ path: 'x', type: 'ExtendedHeader' }),
      hdr({ path: 'y', type: 'NextFileHasLongPath' }),
      file('f'),
      EOA,
    ])
    assert.deepEqual(paths, ['f'])
    assert.deepEqual(warnings, [])
  })

  test('an archive of only empty meta entries is valid tar', () => {
    assert.deepEqual(
      parse([hdr({ path: 'x', type: 'ExtendedHeader' })]).warnings,
      // The input has no entry and no end marker.
      [['TAR_BAD_ARCHIVE', 'Unrecognized archive format']],
    )
  })
})

describe('GNU sparse entries', () => {
  const oct = (n: number) => n.toString(8).padStart(11, '0') + '\0'
  // `used` extents, each with an offset and a length.
  const extents = (used: number) =>
    Buffer.from(
      Array.from({ length: used }, (_, i) => oct(i * 512) + oct(512)).join(
        '',
      ),
    )
  // A header with `used` extents. `flag` is the byte that says that
  // extension blocks follow.
  const sparseHdr = ({
    type = 'SparseFile',
    gnu = true,
    used = 4,
    flag = 1,
    ...h
  }: HeaderData & { gnu?: boolean; used?: number; flag?: number }) => {
    const b = hdr({ path: 'sp', type, ...h })
    if (gnu) b.set(Buffer.from('ustar  \0'), 257)
    b.set(extents(used), 386)
    b[482] = flag
    b.fill(0x20, 148, 156)
    let sum = 0
    for (const c of b) sum += c
    b.set(Buffer.from(sum.toString(8).padStart(6, '0') + '\0 '), 148)
    return b
  }
  const ext = (used: number, more: boolean) => {
    const b = new Uint8Array(512)
    b.set(extents(used))
    b[504] = more ? 1 : 0
    return b
  }
  // The last block of the body is a valid header.
  const body = cat(Buffer.from('a'.repeat(512)), file('hidden'))
  const rest = cat(body, file('last'), EOA)

  for (const size of [100, 512, 10000]) {
    test(`one extension block, in chunks of ${size} bytes`, () => {
      const data = cat(
        file('first'),
        sparseHdr({ size: 1024 }),
        ext(1, false),
        rest,
      )
      const { found, warnings, parser } = parse(chunked(data, size))
      assert.deepEqual(warnings, [])
      assert.deepEqual(
        found.map(f => [f.entry.path, f.entry.type, f.body.length]),
        [
          ['first', 'File', 0],
          ['sp', 'SparseFile', 1024],
          ['last', 'File', 0],
        ],
      )
      assert.equal(parser.position, data.length - 1024)
    })
  }

  test('the place of the body is after the extension blocks', () => {
    const p = new Parser()
    p.push(cat(sparseHdr({ size: 1024 }), ext(1, false), rest))
    assert.equal(p.next()?.type, 'entry')
    assert.equal(p.offset, 1024)
  })

  test('a chain of extension blocks', () => {
    const { paths, warnings } = parse([
      sparseHdr({ size: 1024 }),
      ext(21, true),
      ext(21, true),
      ext(0, false),
      rest,
    ])
    assert.deepEqual(warnings, [])
    assert.deepEqual(paths, ['sp', 'last'])
  })

  test('no extension block', () => {
    const { paths, warnings } = parse([
      sparseHdr({ size: 1024, flag: 0, used: 1 }),
      rest,
    ])
    assert.deepEqual(warnings, [])
    assert.deepEqual(paths, ['sp', 'last'])
  })

  test('the PAX fields and the filter apply to the entry', () => {
    const data = cat(
      pax([['path', 'renamed']]),
      sparseHdr({ size: 1024 }),
      ext(1, false),
      rest,
    )
    assert.deepEqual(parse([data]).paths, ['renamed', 'last'])
    const seen: string[] = []
    const { paths, ignored } = parse([data], {
      filter: path => (seen.push(path), path !== 'renamed'),
    })
    assert.deepEqual(seen, ['renamed', 'last'])
    assert.deepEqual(paths, ['last'])
    assert.deepEqual(
      ignored.map(e => e.path),
      ['renamed'],
    )
  })

  // The PAX fields of each version of the GNU sparse format.
  const v10: [string, string][] = [
    ['GNU.sparse.major', '1'],
    ['GNU.sparse.minor', '0'],
    ['GNU.sparse.realsize', '1024'],
  ]
  const v01: [string, string][] = [
    ['GNU.sparse.size', '1024'],
    ['GNU.sparse.numblocks', '1'],
    ['GNU.sparse.map', '0,1'],
  ]
  const v00: [string, string][] = [
    ['GNU.sparse.size', '1024'],
    ['GNU.sparse.numblocks', '2'],
    ['GNU.sparse.offset', '0'],
    ['GNU.sparse.numbytes', '1'],
    ['GNU.sparse.offset', '512'],
    ['GNU.sparse.numbytes', '1'],
  ]

  test('a file with GNU sparse PAX fields is a sparse entry', () => {
    const { found, warnings } = parse([
      pax([...v10, ['GNU.sparse.name', 'a']]),
      file('GNUSparseFile.0/a', 'map'),
      file('b', 'b'),
      pax([['GNU.sparse.name', 'c'], ...v01]),
      file('GNUSparseFile.0/c', 'c'),
      pax(v00),
      file('d', 'dd'),
      hdr({ path: 'e', type: 'Directory' }),
      EOA,
    ])
    assert.deepEqual(warnings, [])
    assert.deepEqual(
      found.map(f => [f.entry.path, f.entry.type, f.body]),
      [
        ['GNUSparseFile.0/a', 'SparseFile', 'map'],
        ['b', 'File', 'b'],
        ['GNUSparseFile.0/c', 'SparseFile', 'c'],
        ['d', 'SparseFile', 'dd'],
        ['e', 'Directory', ''],
      ],
    )
  })

  // Other tar programs do not agree on these archives.
  const stops: [string, Uint8Array[], string][] = [
    [
      'a sparse header with no GNU magic',
      [sparseHdr({ size: 1024, gnu: false }), ext(1, false)],
      'GNU sparse extension without the GNU magic and 4 extents',
    ],
    [
      'a sparse header with an unused extent',
      [sparseHdr({ size: 1024, used: 3 }), ext(1, false)],
      'GNU sparse extension without the GNU magic and 4 extents',
    ],
    [
      'an extension block with an unused extent, and one more block',
      [sparseHdr({ size: 1024 }), ext(20, true), ext(0, false)],
      'GNU sparse extension block with an unused extent',
    ],
    [
      'a file header with an extent',
      [sparseHdr({ size: 1024, type: 'File', used: 1 }), ext(1, false)],
      'GNU sparse extension in a File header',
    ],
    [
      'a sparse header with no path',
      [sparseHdr({ size: 1024, path: '' }), ext(1, false)],
      'path is required',
    ],
    // GHSA-qxm3-8v55-5657: GNU tar skips `realsize` bytes.
    [
      'a GNU sparse realsize with no version',
      [pax([['GNU.sparse.realsize', '1024']]), file('a')],
      'invalid GNU sparse fields in a PAX header',
    ],
    // bsdtar skips `size` bytes.
    [
      'a GNU sparse size with version 1.0',
      [pax([...v10, ['GNU.sparse.size', '1536']]), file('a', 'map')],
      'invalid GNU sparse fields in a PAX header',
    ],
    [
      'a GNU sparse name with no other field',
      [pax([['GNU.sparse.name', 'readme']]), file('a')],
      'invalid GNU sparse fields in a PAX header',
    ],
    [
      'a GNU sparse major that is not 1',
      [
        pax([['GNU.sparse.major', '2'], ...v10.slice(1)]),
        file('a', 'map'),
      ],
      'invalid GNU sparse fields in a PAX header',
    ],
    [
      'a GNU sparse minor that is not 0',
      [
        pax([v10[0]!, ['GNU.sparse.minor', '1'], v10[2]!]),
        file('a', 'map'),
      ],
      'invalid GNU sparse fields in a PAX header',
    ],
    // Python skips `realsize` bytes.
    [
      'a PAX size and GNU sparse fields',
      [pax([['size', '0'], ...v10]), file('a')],
      'invalid GNU sparse fields in a PAX header',
    ],
    // GNU tar skips `size` bytes.
    [
      'a second GNU sparse numblocks',
      [pax([...v01, ['GNU.sparse.numblocks', '1']]), file('a', 'a')],
      'invalid GNU sparse fields in a PAX header',
    ],
    [
      'a GNU sparse field in a global PAX header',
      [pax(v10, true), file('a', 'map')],
      'GNU sparse field in a global PAX header',
    ],
    // GNU tar and Python make a link with the sparse name.
    [
      'GNU sparse fields for a symbolic link',
      [
        pax([...v10, ['GNU.sparse.name', 'readme']]),
        hdr({ path: 'real', type: 'SymbolicLink', linkpath: 'first' }),
      ],
      'GNU sparse PAX fields for a SymbolicLink entry',
    ],
    // GNU tar skips `realsize` bytes.
    [
      'GNU sparse PAX fields for a header with the GNU magic',
      [pax(v10), sparseHdr({ size: 0, type: 'File', used: 0, flag: 0 })],
      'GNU sparse PAX fields with no ustar magic',
    ],
    [
      'GNU sparse PAX fields for a GNU sparse header',
      [pax(v10), sparseHdr({ size: 1024, flag: 0 })],
      'GNU sparse PAX fields for a SparseFile entry',
    ],
  ]
  for (const [name, blocks, message] of stops) {
    test(`stop at ${name}`, () => {
      const p = new Parser()
      p.push(cat(file('first'), ...blocks, rest))
      p.end()
      assert.equal(p.next()?.type, 'entry')
      assert.equal(p.next()?.type, 'entryEnd')
      assert.throws(() => p.next(), {
        message: `TAR_BAD_ARCHIVE: ${message}`,
      })
      assert.equal(p.next(), undefined)
    })
  }

  test('the flag byte with no extent, in a file header', () => {
    const { paths, warnings } = parse([
      sparseHdr({ size: 1024, type: 'File', used: 0 }),
      rest,
    ])
    assert.deepEqual(warnings, [])
    assert.deepEqual(paths, ['sp', 'last'])
  })

  test('the flag byte is part of a ustar prefix', () => {
    const path = 'p'.repeat(150) + '/f'
    const { paths, warnings } = parse([file(path), EOA])
    assert.deepEqual(warnings, [])
    assert.deepEqual(paths, [path])
  })

  test('the input ends in the extension blocks', () => {
    const { paths, warnings } = parse([
      file('first'),
      sparseHdr({ size: 1024 }),
      ext(21, true),
    ])
    assert.deepEqual(paths, ['first'])
    assert.deepEqual(warnings, [
      [
        'TAR_BAD_ARCHIVE',
        'Truncated input (in the extension blocks of a GNU sparse header)',
      ],
    ])
  })
})
