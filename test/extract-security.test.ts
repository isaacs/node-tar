// The security rules of the extraction. Each group names the reports
// that it covers.
import * as nodeFs from 'node:fs'
import { assert, cleanup, describe, test } from 'ubqtest'
import { Header, type HeaderData } from '../src/header.js'
import type { ExtractFS, ExtractFSSync } from '../src/fs.js'
import { normalizeUnicode } from '../src/normalize-unicode.js'
import { EntryData } from '../src/read-entry.js'
import { UnpackBase } from '../src/unpack.js'
import {
  cat,
  ent,
  EOA,
  extract,
  extractSync,
  hdr,
  hookFs,
  isWindows,
  linkTarget,
  longLink,
  longPath,
  pax,
  resolve,
  rootOf,
  runExtract,
  SKIP,
  statMode,
  testdir,
} from './helpers.js'

const modes = ['async', 'sync'] as const
const MTIME = new Date('2001-02-03T04:05:06Z')

const link = (path: string, linkpath: string) =>
  hdr({ path, linkpath, type: 'SymbolicLink', mode: 0o755 })
const hard = (path: string, linkpath: string) =>
  hdr({ path, linkpath, type: 'Link' })
const dir = (path: string, more: HeaderData = {}) =>
  hdr({ path, type: 'Directory', mode: 0o755, ...more })
const read = (...parts: string[]) =>
  nodeFs.readFileSync(resolve(...parts), 'utf8')
const brief = (warnings: [string, string, unknown][]) =>
  warnings.map(([code, message]) => [code, message])

// A file system in memory that has only the directory `root`. The
// value of a directory in `nodes` is null. The value of a file is
// its content. `calls` has each unlink and each rename.
const memFs = (root: string) => {
  const nodes = new Map<string, string | null>([[root, null]])
  const calls: string[][] = []
  const fds: string[] = []
  const error = (code: string) => Object.assign(new Error(code), { code })
  const lstat = (path: string) => {
    const node = nodes.get(path)
    if (node === undefined) throw error('ENOENT')
    return {
      isDirectory: () => node === null,
      isFile: () => node !== null,
      isSymbolicLink: () => false,
      nlink: 1,
      mode: 0o755,
      mtime: MTIME,
    }
  }
  const mkdir = (path: string) => {
    if (nodes.has(path)) throw error('EEXIST')
    nodes.set(path, null)
    return undefined
  }
  const open = (path: string) => {
    nodes.set(path, '')
    return fds.push(path) - 1
  }
  const write = (fd: number, data: Uint8Array) => {
    const path = fds[fd] as string
    nodes.set(path, nodes.get(path) + new TextDecoder().decode(data))
    return data.length
  }
  const unlink = (path: string) => {
    calls.push(['unlink', path])
    nodes.delete(path)
  }
  const rename = (from: string, to: string) => {
    calls.push(['rename', from, to])
    nodes.set(to, nodes.get(from) as string | null)
    nodes.delete(from)
  }
  const no = () => {}
  const noAsync = async () => {}
  const fs: ExtractFS = {
    open: async path => {
      const fd = open(path)
      return {
        write: async data => write(fd, data),
        utimes: noAsync,
        chown: noAsync,
        close: noAsync,
      }
    },
    stat: async path => lstat(path),
    lstat: async path => lstat(path),
    mkdir: async path => mkdir(path),
    chmod: noAsync,
    chown: noAsync,
    lchown: noAsync,
    utimes: noAsync,
    lutimes: noAsync,
    rmdir: noAsync,
    unlink: async path => unlink(path),
    rename: async (from, to) => rename(from, to),
    link: noAsync,
    symlink: noAsync,
  }
  const fsSync: ExtractFSSync = {
    openSync: open,
    writeSync: write,
    futimesSync: no,
    fchownSync: no,
    closeSync: no,
    statSync: lstat,
    lstatSync: lstat,
    mkdirSync: mkdir,
    chmodSync: no,
    chownSync: no,
    lchownSync: no,
    utimesSync: no,
    lutimesSync: no,
    rmdirSync: no,
    unlinkSync: unlink,
    renameSync: rename,
    linkSync: no,
    symlinkSync: no,
  }
  return { fs, fsSync, nodes, calls }
}

// A symlink in the archive must not resolve outside of the extraction
// directory. GHSA-3wwj-8j6r-q339, GHSA-jmj2-9c5q-vw73,
// GHSA-hqgx-p3r3-2cfg, and their duplicates.
describe('symlink targets that can leave the cwd', () => {
  const unpack = async (mode: 'async' | 'sync', entries: Uint8Array[]) => {
    const root = testdir({ 'outside.txt': 'outside', cwd: {} })
    const cwd = resolve(root, 'cwd')
    const { warnings } = await runExtract(
      mode,
      { cwd },
      cat(...entries, EOA),
    )
    return { cwd, warnings: brief(warnings) }
  }

  const escapes: Record<string, [Uint8Array[], string, string]> = {
    "'..' after an earlier symlink": [
      [link('s1', '.'), link('esc', 's1/../outside.txt')],
      "linkpath contains '..' after a path portion",
      'esc',
    ],
    "'..' after a later symlink": [
      [link('esc', 'x/y/../outside.txt'), dir('x'), link('x/y', '..')],
      "linkpath contains '..' after a path portion",
      'esc',
    ],
    "'..' after a nested symlink": [
      [
        dir('a'),
        link('a/b', '../x'),
        link('a/esc', 'b/../../outside.txt'),
      ],
      "linkpath contains '..' after a path portion",
      'a/esc',
    ],
    "entry path that ends in '/.'": [
      [link('esc/.', '../outside.txt')],
      'linkpath escapes extraction directory',
      'esc',
    ],
    "entry path that ends in '/./'": [
      [link('esc/./', '../outside.txt')],
      'linkpath escapes extraction directory',
      'esc',
    ],
    "nested entry path that ends in '/.'": [
      [dir('a'), link('a/esc/.', '../../outside.txt')],
      'linkpath escapes extraction directory',
      'a/esc',
    ],
    'backslash in a directory name': [
      [dir('A\\B'), link('esc', 'A\\B/../../outside.txt')],
      "linkpath contains '..' after a path portion",
      'esc',
    ],
    'only ..': [
      [link('esc', '..')],
      'linkpath escapes extraction directory',
      'esc',
    ],
  }

  // GHSA-4fq2-59rh-c7cw. On POSIX, each first part is one name. On
  // Windows, these targets stay in the directory.
  if (!isWindows) {
    Object.assign(escapes, {
      'a name of only dots and backslashes': [
        [dir('a'), link('a/esc', '.\\./../outside.txt')],
        "linkpath contains '..' after a path portion",
        'a/esc',
      ],
      'a name of .. parts and backslashes': [
        [dir('a/b/c'), link('a/b/c/esc', '..\\../../outside.txt')],
        "linkpath contains '..' after a path portion",
        'a/b/c/esc',
      ],
    })
  }

  for (const mode of modes) {
    for (const [name, [entries, message, esc]] of Object.entries(
      escapes,
    )) {
      test(`reject ${name}, ${mode}`, async () => {
        const { cwd, warnings } = await unpack(mode, entries)
        assert.deepEqual(warnings, [['TAR_ENTRY_ERROR', message]])
        assert.throws(() => nodeFs.lstatSync(resolve(cwd, esc)), {
          code: 'ENOENT',
        })
      })
    }

    test(`allow leading .. that stays in the directory, ${mode}`, async () => {
      const { cwd, warnings } = await unpack(mode, [
        dir('a'),
        dir('a/b'),
        hdr({ path: 'f', type: 'File' }),
        link('a/b/l', '../../f'),
        link('a/m', './b/./'),
        link('a/b/n', '../b'),
      ])
      assert.deepEqual(warnings, [])
      assert.equal(
        nodeFs.readlinkSync(resolve(cwd, 'a/b/l')),
        linkTarget('../../f'),
      )
      assert.equal(
        nodeFs.readlinkSync(resolve(cwd, 'a/m')),
        linkTarget('./b/./'),
      )
      assert.equal(
        nodeFs.readlinkSync(resolve(cwd, 'a/b/n')),
        linkTarget('../b'),
      )
      assert.equal(
        nodeFs.realpathSync(resolve(cwd, 'a/b/l')),
        nodeFs.realpathSync(resolve(cwd, 'f')),
      )
    })
  }
})

// GHSA-8qq5-rm4j-mr97
describe('hard link and symlink targets with absolute paths', () => {
  const targetSym = '/some/absolute/path'

  for (const mode of modes) {
    test(mode, async () => {
      const root = testdir({ 'secret.txt': 'ORIGINAL DATA', out: {} })
      const out = resolve(root, 'out')
      const data = cat(
        hard('exploit_hard', resolve(root, 'secret.txt')),
        dir('sub/'),
        hard('sub/exploit_sub', '../secret.txt'),
        link('exploit_sym', targetSym),
        link('secret.txt', '../secret.txt'),
        dir('a/'),
        link('a/link', '/../a/target'),
        link('a/winrootdotslink', 'c:..\\foo\\bar'),
        link('a/winrootdotsescapelink', 'c:..\\..\\..\\..\\foo\\bar'),
        EOA,
      )
      const opt = { cwd: out, jobs: 1 }
      const { warnings } = await runExtract(mode, opt, data)
      assert.deepEqual(
        brief(warnings).map(([code, message]) => [
          code,
          message?.replace(/, link .*$/, ', link'),
        ]),
        [
          [
            'TAR_ENTRY_INFO',
            `stripping ${rootOf(root)} from absolute linkpath`,
          ],
          ['TAR_ENTRY_ERROR', 'ENOENT: no such file or directory, link'],
          ['TAR_ENTRY_ERROR', "linkpath contains '..'"],
          ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
          ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
          ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
          ['TAR_ENTRY_INFO', 'stripping c: from absolute linkpath'],
          ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
        ],
      )

      // No hard link to the file outside was made.
      assert.throws(() => nodeFs.lstatSync(resolve(out, 'exploit_hard')), {
        code: 'ENOENT',
      })
      assert.throws(
        () => nodeFs.lstatSync(resolve(out, 'sub/exploit_sub')),
        { code: 'ENOENT' },
      )
      assert.equal(read(root, 'secret.txt'), 'ORIGINAL DATA')

      // The root of an absolute symlink target is removed.
      assert.equal(
        nodeFs.readlinkSync(resolve(out, 'exploit_sym')),
        linkTarget('some/absolute/path'),
      )
      assert.throws(() => nodeFs.lstatSync(resolve(out, 'secret.txt')), {
        code: 'ENOENT',
      })
      assert.equal(
        nodeFs.readlinkSync(resolve(out, 'a/link')),
        linkTarget('../a/target'),
      )
      assert.equal(
        nodeFs.readlinkSync(resolve(out, 'a/winrootdotslink')),
        '..\\foo\\bar',
      )
      assert.throws(
        () => nodeFs.lstatSync(resolve(out, 'a/winrootdotsescapelink')),
        { code: 'ENOENT' },
      )
    })

    test(`an absolute hard link target in the cwd is used as relative, ${mode}`, async () => {
      const cwd = testdir({ f: 'content' })
      const data = cat(hard('l', '/f'), EOA)
      const { warnings } = await runExtract(mode, { cwd }, data)
      assert.deepEqual(brief(warnings), [
        ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
      ])
      assert.equal(
        nodeFs.statSync(cwd + '/l').ino,
        nodeFs.statSync(cwd + '/f').ino,
      )
    })
  }
})

// GHSA-r6q2-hw4h-h46w: names that differ only in Unicode form or in
// case can be one file on disk.
describe('names that can be the same file', () => {
  const chars = {
    ['ﬀ'.normalize('NFC')]: 'FF',
    ['ﬁ'.normalize('NFC')]: 'FI',
    ['ﬂ'.normalize('NFC')]: 'FL',
    ['ﬃ'.normalize('NFC')]: 'FFI',
    ['ﬄ'.normalize('NFC')]: 'FFL',
    ['ﬅ'.normalize('NFC')]: 'ST',
    ['ﬆ'.normalize('NFC')]: 'ST',
    ['ẛ'.normalize('NFC')]: 'Ṡ',
    ['ß'.normalize('NFC')]: 'SS',
    ['ẞ'.normalize('NFC')]: 'SS',
    ['ſ'.normalize('NFC')]: 'S',
  }

  for (const [c, n] of Object.entries(chars)) {
    for (const mode of modes) {
      test(`${c} => ${n}: link then file, ${mode}`, async () => {
        assert.equal(normalizeUnicode(c), normalizeUnicode(n))
        const cwd = testdir({})
        const data = cat(
          link(c, './target'),
          ent({ path: n, type: 'File' }, 'x'),
          EOA,
        )
        await runExtract(mode, { cwd }, data)
        assert.throws(() => nodeFs.statSync(resolve(cwd, 'target')), Error)
        assert.equal(read(cwd, n), 'x')
      })

      test(`${c} => ${n}: file then link, ${mode}`, async () => {
        const cwd = testdir({})
        const data = cat(
          ent({ path: n, type: 'File' }, 'x'),
          link(c, './target'),
          EOA,
        )
        await runExtract(mode, { cwd }, data)
        assert.throws(() => nodeFs.statSync(resolve(cwd, 'target')), Error)
        assert.equal(
          nodeFs.lstatSync(resolve(cwd, c)).isSymbolicLink(),
          true,
        )
      })
    }
  }

  test('entries with such names are extracted in order', async () => {
    // Each open waits, so that entries that run at one time overlap.
    const { fs, calls } = hookFs()
    const slow: ExtractFS = {
      ...fs,
      open: async (...args) => {
        await new Promise(res => setTimeout(res, 10))
        return fs.open(...args)
      },
    }
    const cwd = testdir({})
    const input = cat(
      ent({ path: 'ﬁ', type: 'File' }, '1'),
      ent({ path: 'FI', type: 'File' }, '2'),
      ent({ path: 'fi', type: 'File' }, '3'),
      ent({ path: 'other', type: 'File' }, '4'),
      EOA,
    )
    await extract({ cwd, fs: slow, input })
    const ops = calls
      .filter(c => c[0] === 'open' || c[0] === 'close')
      .map(c => `${String(c[0])} ${String(c[1]).slice(cwd.length + 1)}`)
    // If two of the names are one file, the open that makes a new
    // file fails, and a second open of that name follows.
    assert.deepEqual(
      ops.filter((op, i) => !op.endsWith('other') && op !== ops[i - 1]),
      ['open ﬁ', 'close ﬁ', 'open FI', 'close FI', 'open fi', 'close fi'],
    )
    // An entry with a different name does not wait. With the platform
    // 'win32', one entry is extracted at a time.
    if (!isWindows) {
      assert.lessThan(ops.indexOf('open other'), ops.indexOf('open FI'))
    }
  })
})

// A symlink that another process puts at the path of a file, after
// the check of the path, must not be followed.
const skip =
  typeof nodeFs.constants.O_NOFOLLOW !== 'number' && 'no O_NOFOLLOW flag'
for (const mode of modes) {
  test(
    `extract does not follow a raced-in symlink, ${mode}`,
    { skip },
    async () => {
      // A file is at the path, so the extraction does the check.
      const root = testdir({
        cwd: { 'victim.txt': 'old\n' },
        'target.txt': 'ORIGINAL\n',
      })
      const cwd = resolve(root, 'cwd')
      const target = resolve(root, 'target.txt')
      const victim = resolve(cwd, 'victim.txt')
      const data = cat(
        ent({ path: 'victim.txt', type: 'File' }, 'PWNED\n'),
        EOA,
      )

      let raced = false
      const { warnings } = await runExtract(mode, { cwd }, data, {
        lstat: (path: unknown) => {
          if (!raced && path === victim) {
            raced = true
            nodeFs.unlinkSync(victim)
            nodeFs.symlinkSync(target, victim)
            throw Object.assign(new Error('raced symlink'), {
              code: 'ENOENT',
            })
          }
        },
      })

      assert.equal(raced, true)
      assert.equal(read(target), 'ORIGINAL\n')
      assert.equal(nodeFs.lstatSync(victim).isSymbolicLink(), true)
      assert.equal(warnings.length, 1)
      assert.equal(warnings[0]?.[0], 'TAR_ENTRY_ERROR')
      assert.match(
        warnings[0]?.[1],
        /ELOOP|symbolic link|Too many symbolic links/,
      )
    },
  )
}

// The open that makes a new file fails if an object of any type is
// at the path. So it does not follow a symbolic link, and it does not
// write into a file that exists.
describe(
  'the open of a new file',
  { skip: isWindows && 'no O_EXCL open with the platform win32' },
  () => {
    const data = cat(
      ent({ path: 'victim.txt', type: 'File' }, 'PWNED\n'),
      EOA,
    )
    const { O_EXCL } = nodeFs.constants
    // True for each open of the path that has O_EXCL.
    const excl = (calls: unknown[][], path: string) =>
      calls
        .filter(c => c[0] === 'open' && c[1] === path)
        .map(c => (Number(c[2]) & O_EXCL) !== 0)

    for (const mode of modes) {
      // Put an object at the path after the directory work, immediately
      // before the first open.
      const race = async (cwd: string, put: (victim: string) => void) => {
        const victim = resolve(cwd, 'victim.txt')
        let raced = false
        const res = await runExtract(mode, { cwd }, data, {
          open: (path: unknown) => {
            if (!raced && path === victim) {
              raced = true
              put(victim)
            }
          },
        })
        assert.equal(raced, true)
        assert.deepEqual(excl(res.calls, victim), [true, false])
        return { ...res, victim }
      }

      test(`a raced-in symlink to a file is replaced, ${mode}`, async () => {
        const root = testdir({ cwd: {}, 'target.txt': 'ORIGINAL\n' })
        const target = resolve(root, 'target.txt')
        const { warnings, victim } = await race(resolve(root, 'cwd'), v =>
          nodeFs.symlinkSync(target, v),
        )
        assert.deepEqual(warnings, [])
        assert.equal(read(target), 'ORIGINAL\n')
        assert.equal(nodeFs.lstatSync(victim).isFile(), true)
        assert.equal(read(victim), 'PWNED\n')
      })

      test(`a raced-in symlink to no file makes no target, ${mode}`, async () => {
        const root = testdir({ cwd: {} })
        const target = resolve(root, 'target.txt')
        const { warnings, victim } = await race(resolve(root, 'cwd'), v =>
          nodeFs.symlinkSync(target, v),
        )
        assert.deepEqual(warnings, [])
        assert.equal(nodeFs.existsSync(target), false)
        assert.equal(nodeFs.lstatSync(victim).isFile(), true)
        assert.equal(read(victim), 'PWNED\n')
      })

      test(`a raced-in hard link is replaced, ${mode}`, async () => {
        const root = testdir({ cwd: {}, 'target.txt': 'ORIGINAL\n' })
        const target = resolve(root, 'target.txt')
        const { warnings, victim } = await race(resolve(root, 'cwd'), v =>
          nodeFs.linkSync(target, v),
        )
        assert.deepEqual(warnings, [])
        assert.equal(read(target), 'ORIGINAL\n')
        assert.equal(nodeFs.statSync(target).nlink, 1)
        assert.equal(read(victim), 'PWNED\n')
      })

      test(`a file with the keep option is not changed, ${mode}`, async () => {
        const cwd = testdir({ 'victim.txt': 'ORIGINAL\n' })
        const victim = resolve(cwd, 'victim.txt')
        const { warnings, calls } = await runExtract(
          mode,
          { cwd, keep: true },
          data,
          {},
        )
        assert.deepEqual(warnings, [])
        assert.deepEqual(excl(calls, victim), [true])
        assert.equal(read(victim), 'ORIGINAL\n')
      })

      test(`a symlink in the parent path is an error, ${mode}`, async () => {
        const root = testdir({ cwd: { d: {} }, out: {} })
        const cwd = resolve(root, 'cwd')
        const nested = cat(
          ent({ path: 'd/f', type: 'File' }, 'PWNED\n'),
          EOA,
        )
        // The directory becomes a symbolic link after its check.
        let raced = false
        const { warnings } = await runExtract(mode, { cwd }, nested, {
          open: (path: unknown) => {
            if (!raced && path === resolve(cwd, 'd/f')) {
              raced = true
              nodeFs.rmdirSync(resolve(cwd, 'd'))
              nodeFs.symlinkSync(resolve(root, 'out'), resolve(cwd, 'd'))
            }
          },
        })
        assert.equal(raced, true)
        assert.equal(warnings.length, 1)
        assert.equal(warnings[0]?.[0], 'TAR_ENTRY_ERROR')
        // The file is made, with no content.
        assert.equal(read(resolve(root, 'out/f')), '')
      })
    }
  },
)

// Defects and hardening items from security reports that are not
// archive-only attacks: GHSA-5x73-x9rx-m7x2, GHSA-m6rr-3gqh-4f88,
// GHSA-qf42-f7hw-qxrq.
describe('hardening', () => {
  for (const mode of modes) {
    test(`${mode}: directory times do not follow a symlink`, async () => {
      const root = testdir({ cwd: {}, outside: {} })
      const cwd = resolve(root, 'cwd')
      const outside = resolve(root, 'outside')
      const before = nodeFs.statSync(outside).mtime
      const data = cat(dir('d/', { mtime: MTIME }), EOA)
      // Replace the new directory with a symlink at the last moment
      // before the code sets the times.
      const { calls } = await runExtract(mode, { cwd }, data, {
        lutimes: (p: unknown) => {
          assert.equal(p, resolve(cwd, 'd'))
          nodeFs.rmdirSync(resolve(cwd, 'd'))
          nodeFs.symlinkSync(outside, resolve(cwd, 'd'))
        },
      })
      assert.deepEqual(
        calls.filter(c => /utimes/.test(String(c[0]))).map(c => c[0]),
        ['lutimes'],
      )
      assert.deepEqual(nodeFs.statSync(outside).mtime, before)
      assert.deepEqual(nodeFs.lstatSync(resolve(cwd, 'd')).mtime, MTIME)
    })

    test(`${mode}: directory owner does not follow a symlink`, async () => {
      const root = testdir({ cwd: {} })
      const cwd = resolve(root, 'cwd')
      const data = cat(dir('d/'), EOA)
      const { uid, gid } = nodeFs.statSync(cwd)
      const opt = { cwd, uid, gid, forceChown: true, noMtime: true }
      const { calls } = await runExtract(mode, opt, data, {})
      const chowns = calls.filter(c => /chown/.test(String(c[0])))
      // The code that makes the directory can also set the owner.
      assert.notEqual(chowns.length, 0)
      for (const call of chowns) {
        assert.deepEqual(call, ['lchown', resolve(cwd, 'd'), uid, gid])
      }
    })

    test(`${mode}: options do not come from Object.prototype`, async () => {
      const root = testdir({ cwd: {} })
      const cwd = resolve(root, 'cwd')
      const file = resolve(root, 'a.tar')
      const block = Buffer.from(ent({ path: 'x', type: 'File' }, 'escape'))
      // The Header class does not write '..', so write the name and
      // the checksum by hand.
      block.fill(0, 0, 100)
      block.write('../escaped', 0)
      block.fill(' ', 148, 156)
      const sum = block.subarray(0, 512).reduce((a, b) => a + b, 0)
      block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
      nodeFs.writeFileSync(file, cat(block, EOA))

      const proto = Object.prototype as {
        preservePaths?: boolean
        strip?: number
        input?: Uint8Array
      }
      proto.preservePaths = true
      proto.strip = 1
      proto.input = EOA
      cleanup(() => {
        delete proto.preservePaths
        delete proto.strip
        delete proto.input
      })
      const warnings: string[] = []
      const onwarn = (_: string, message: string) => {
        warnings.push(message)
      }
      if (mode === 'sync') {
        extractSync({ file, cwd, onwarn, fs: nodeFs })
      } else {
        await extract({ file, cwd, onwarn, fs: nodeFs.promises })
      }
      delete proto.preservePaths
      delete proto.strip
      delete proto.input
      assert.deepEqual(warnings, ["path contains '..'"])
      assert.equal(nodeFs.existsSync(resolve(root, 'escaped')), false)
    })

    // GHSA-3482-qrvx-gvgq
    test(`${mode}: no setuid, setgid, or sticky bit from an archive`, async () => {
      const cwd = testdir({})
      const data = cat(
        dir('d', { mode: 0o7777 }),
        ent({ path: 'f', type: 'File', mode: 0o6755 }, 'x'),
        ent({ path: 'g', type: 'File', mode: 0o1644 }, 'x'),
        EOA,
      )
      // Some systems remove these bits when a normal user makes a
      // file, so also check the mode that the code asks for.
      const opt = { cwd, chmod: true, processUmask: 0o22, jobs: 1 }
      const { calls } = await runExtract(mode, opt, data, {})
      assert.deepEqual(
        calls.filter(c => c[0] === 'open').map(c => [c[1], c[3]]),
        [
          [resolve(cwd, 'f'), 0o755],
          [resolve(cwd, 'g'), 0o644],
        ],
      )
      assert.deepEqual(
        calls
          .filter(c => c[0] === 'mkdir' || c[0] === 'chmod')
          .map(c => [c[0], c[2]]),
        [
          ['mkdir', { mode: 0o777 }],
          ['chmod', 0o777],
        ],
      )
      assert.equal(
        nodeFs.statSync(resolve(cwd, 'd')).mode & 0o7777,
        statMode(0o777),
      )
      assert.equal(nodeFs.statSync(resolve(cwd, 'f')).mode & 0o7000, 0)
    })
  }

  test('sync: no use of the file descriptor after a write error', () => {
    const cwd = testdir({})
    const body = 'A'.repeat(512) + 'B'.repeat(512)
    const archive = cat(
      ent({ path: 'f', type: 'File', mtime: MTIME }, body),
      EOA,
    )
    let failed = false
    const { fsSync, calls } = hookFs({
      write: () => {
        if (!failed) {
          failed = true
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
        }
      },
    })
    const warnings: string[] = []
    extractSync({
      cwd,
      fs: fsSync,
      // The header and the first body block, then the rest.
      input: [archive.subarray(0, 1024), archive.subarray(1024)],
      onwarn: (_, message) => {
        warnings.push(message)
      },
    })
    const ops = calls.map(c => c[0])
    assert.equal(ops.filter(op => op === 'write').length, 1)
    assert.equal(ops.filter(op => op === 'close').length, 1)
    assert.equal(ops.filter(op => op === 'futimes').length, 0)
    assert.equal(ops[ops.length - 1], 'close')
    assert.deepEqual(warnings, ['no space'])
  })

  for (const mode of modes) {
    test(`${mode}: a file that replaces a directory is made one time`, async () => {
      const cwd = testdir({ f: {} })
      const data = cat(ent({ path: 'f', type: 'File' }, 'data'), EOA)
      const { calls } = await runExtract(mode, { cwd }, data, {})
      // The open that fails because the path exists is not counted.
      const { O_EXCL } = nodeFs.constants
      const opens = calls.filter(
        c => c[0] === 'open' && !(Number(c[2]) & O_EXCL),
      )
      assert.equal(opens.length, 1)
      assert.equal(read(cwd, 'f'), 'data')
    })

    test(`${mode}: an entry cannot replace the extraction directory`, async () => {
      const root = testdir({ cwd: { keep: 'keep' } })
      const cwd = resolve(root, 'cwd')
      const data = cat(
        link('.', 'elsewhere'),
        hard('./', 'keep'),
        dir('.', { mode: 0o700 }),
        EOA,
      )
      const opt = {
        cwd,
        preservePaths: true,
        chmod: true,
        processUmask: 0,
      }
      const { warnings, calls } = await runExtract(mode, opt, data, {})
      assert.deepEqual(warnings, [])
      assert(nodeFs.lstatSync(cwd).isDirectory())
      assert.equal(read(cwd, 'keep'), 'keep')
      // A directory entry can set the mode of the directory.
      assert.equal(nodeFs.statSync(cwd).mode & 0o777, statMode(0o700))
      assert.deepEqual(
        calls.map(c => c[0]),
        ['stat', 'lstat', 'chmod', 'stat'],
      )
    })
  }

  for (const mode of modes) {
    for (const [platform, cwd, root] of [
      ['posix', '/', '/'],
      ['win32', 'c:\\', 'c:/'],
    ] as const) {
      test(`${mode}: ${platform} entries extract under a root cwd`, async () => {
        const { fs, fsSync, nodes } = memFs(root)
        const data = cat(
          dir('d'),
          ent({ path: 'd/f', type: 'File' }, 'data'),
          ent({ path: 'top', type: 'File' }, 'top'),
          EOA,
        )
        const warnings: unknown[][] = []
        const opt = {
          cwd,
          platform,
          input: data,
          onwarn: (...w: unknown[]) => warnings.push(w),
        }
        if (mode === 'sync') extractSync({ ...opt, fs: fsSync })
        else await extract({ ...opt, fs })
        assert.deepEqual(warnings, [])
        assert.deepEqual(Object.fromEntries(nodes), {
          [root]: null,
          [root + 'd']: null,
          [root + 'd/f']: 'data',
          [root + 'top']: 'top',
        })
      })

      test(`${mode}: ${platform} removes a file with the unlink option`, async () => {
        const { fs, fsSync, nodes, calls } = memFs(root)
        nodes.set(root + 'f', 'old')
        const input = cat(ent({ path: 'f', type: 'File' }, 'new'), EOA)
        const opt = { cwd, platform, unlink: true, input }
        if (mode === 'sync') extractSync({ ...opt, fs: fsSync })
        else await extract({ ...opt, fs })
        assert.equal(nodes.get(root + 'f'), 'new')
        // Only 'win32' gives the file a new name first.
        const name = /^c:\/f\.DELETE\.[0-9a-f]{32}$/
        assert.match<unknown>(
          calls,
          platform === 'posix'
            ? [['unlink', '/f']]
            : [
                ['rename', 'c:/f', name],
                ['unlink', name],
              ],
        )
      })
    }
  }

  // The checks of the path refuse each known escape before this
  // check. The test gives the check a resolved path directly.
  test('a resolved path that is not below the cwd is refused', () => {
    const cases = [
      ['posix', '/a/b', '/a/b/x', true],
      ['posix', '/a/b', '/a/bc/x', false],
      ['posix', '/a/b', '/a', false],
      ['posix', '/a/b', '/x', false],
      ['posix', '/', '/x', true],
      ['win32', 'c:\\', 'c:/x', true],
      ['win32', 'c:\\', 'd:/x', false],
      ['win32', 'c:\\a', 'c:/ab/x', false],
    ] as const
    for (const [platform, cwd, resolved, ok] of cases) {
      const warnings: [string, string][] = []
      const unpack = new UnpackBase({
        cwd,
        platform,
        fs: {},
        onwarn: (code, message) => warnings.push([code, message]),
      })
      unpack.resolve = () => resolved
      const entry = new EntryData(new Header({ path: 'x', type: 'File' }))
      assert.equal(unpack.check(entry), ok, `${cwd} ${resolved}`)
      assert.deepEqual(
        warnings,
        ok ? [] : [['TAR_ENTRY_ERROR', 'path escaped extraction target']],
      )
    }
  })
})

// A small archive must not use memory or CPU without limit, or stop
// the extraction. GHSA-343g-5v7x-x325, GHSA-7c32-79xj-j3jp,
// GHSA-98v3-7xjr-fg83, GHSA-25mm-r35j-6hgm.
describe('resource limits', () => {
  const unpack = async (
    mode: 'async' | 'sync',
    chunks: Uint8Array[],
    opt = {},
    cwd = testdir({}),
  ) => {
    const { warnings } = await runExtract(
      mode,
      { cwd, ...opt },
      cat(...chunks, EOA),
    )
    return { cwd, warnings: brief(warnings) }
  }

  for (const mode of modes) {
    test(`reject a linkpath that is too deep, ${mode}`, async () => {
      const { cwd, warnings } = await unpack(mode, [
        longLink('a/'.repeat(1024) + 'x'),
        hdr({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
      ])
      assert.deepEqual(warnings, [
        ['TAR_ENTRY_ERROR', 'linkpath excessively deep'],
      ])
      assert.deepEqual(nodeFs.readdirSync(cwd), [])
    })

    test(`a deep linkpath with no depth limit, ${mode}`, async () => {
      const target = 'a/'.repeat(1024) + 'x'
      const cwd = testdir({})
      const data = cat(
        longLink(target),
        hdr({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
        EOA,
      )
      const opt = { cwd, maxDepth: Infinity }
      // The system refuses a target of this length.
      const { warnings, calls } = await runExtract(mode, opt, data, {
        symlink: () => SKIP,
      })
      assert.deepEqual(warnings, [])
      assert.deepEqual(
        calls.filter(c => c[0] === 'symlink'),
        [['symlink', target, cwd + '/ln']],
      )
    })

    test(`reject a linkpath that is too long, ${mode}`, async () => {
      const { cwd, warnings } = await unpack(mode, [
        longLink('a'.repeat(32769)),
        hdr({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
      ])
      assert.deepEqual(warnings, [
        ['TAR_ENTRY_ERROR', 'linkpath excessively long'],
      ])
      assert.deepEqual(nodeFs.readdirSync(cwd), [])
    })

    test(`a long name entry over maxMetaEntrySize stops the extraction, ${mode}`, async () => {
      await assert.rejects(
        unpack(
          mode,
          [
            longPath('long/' + 'a'.repeat(200)),
            hdr({ path: 'f', type: 'File' }),
          ],
          { maxMetaEntrySize: 100 },
        ),
        {
          message:
            'TAR_BAD_ARCHIVE: NextFileHasLongPath entry larger than maxMetaEntrySize',
        },
      )
    })

    test(`reject a path that is too long, ${mode}`, async () => {
      const { cwd, warnings } = await unpack(mode, [
        longPath(('a'.repeat(99) + '/').repeat(400) + 'x'),
        hdr({ path: 'f', type: 'File' }),
      ])
      assert.deepEqual(warnings, [
        ['TAR_ENTRY_ERROR', 'path excessively long'],
      ])
      assert.deepEqual(nodeFs.readdirSync(cwd), [])
    })

    const related: Record<string, HeaderData> = {
      'a link to its parent directory': {
        path: 'a/b',
        type: 'Link',
        linkpath: 'a',
      },
      'a symlink to its child': {
        path: 'a',
        type: 'SymbolicLink',
        linkpath: 'a/b',
      },
      'a symlink to its parent directory': {
        path: 'a/b',
        type: 'SymbolicLink',
        linkpath: 'a',
      },
      'a symlink to its own path': {
        path: 'a',
        type: 'SymbolicLink',
        linkpath: './a',
      },
    }
    for (const [name, header] of Object.entries(related)) {
      test(`extraction continues after ${name}, ${mode}`, async () => {
        const { cwd } = await unpack(mode, [
          hdr(header),
          ent({ path: 'after.txt', type: 'File' }, 'ok'),
        ])
        assert.equal(read(cwd, 'after.txt'), 'ok')
      })
    }

    // https://github.com/isaacs/node-tar/issues/469
    test(`a symlink to its parent directory, with strip, ${mode}`, async () => {
      const { cwd, warnings } = await unpack(
        mode,
        [
          hdr({ path: 'x/a/b', type: 'SymbolicLink', linkpath: 'a' }),
          ent({ path: 'x/after.txt', type: 'File' }, 'ok'),
        ],
        { strip: 1 },
      )
      assert.deepEqual(warnings, [])
      assert.equal(read(cwd, 'after.txt'), 'ok')
    })

    test(`a global linkpath stops the extraction, ${mode}`, async () => {
      await assert.rejects(
        unpack(mode, [
          pax([['linkpath', 'a']], true),
          ent({ path: 'a/b', type: 'File' }, 'b'),
        ]),
        {
          message: 'TAR_BAD_ARCHIVE: size or path in a global PAX header',
        },
      )
    })

    test(`the extraction ends after an entry that fails, ${mode}`, async () => {
      const { cwd, warnings } = await unpack(mode, [
        hdr({ path: 'l', type: 'Link', linkpath: 'missing' }),
        ent({ path: 'after.txt', type: 'File' }, 'ok'),
      ])
      assert.equal(warnings.length, 1)
      assert.equal(warnings[0]?.[0], 'TAR_ENTRY_ERROR')
      assert.match(warnings[0]?.[1], /^ENOENT/)
      assert.equal(read(cwd, 'after.txt'), 'ok')
    })

    test(`the extraction ends after an entry that is skipped, ${mode}`, async () => {
      const cwd = testdir({ f: 'old' })
      const { warnings } = await unpack(
        mode,
        [ent({ path: 'f', type: 'File' }, 'new')],
        { keep: true },
        cwd,
      )
      assert.deepEqual(warnings, [])
      assert.equal(read(cwd, 'f'), 'old')
    })
  }
})

// A local process replaces a parent directory of an entry with a
// symbolic link, after the extraction checks the directory and
// before it makes the entry. GHSA-2wgf-wpj6-9qw5.
describe('a parent directory becomes a symbolic link', () => {
  const cases = {
    File: ['open', ent({ path: 'd/x', type: 'File' }, 'pwned')],
    Directory: ['mkdir', dir('d/x')],
    SymbolicLink: ['symlink', link('d/x', 'target')],
    Link: ['link', hard('d/x', 'target')],
  } as const

  for (const mode of modes) {
    for (const [type, [op, entry]] of Object.entries(cases)) {
      test(`${type}, ${mode}`, async () => {
        const top = testdir({ in: { target: 'target' }, out: {} })
        const cwd = resolve(top, 'in')
        const out = resolve(top, 'out')
        let swapped = false
        const { warnings } = await runExtract(
          mode,
          { cwd },
          cat(entry, ent({ path: 'e/after', type: 'File' }, 'after'), EOA),
          {
            // The path of the entry is the last argument of `link`
            // and `symlink`, and the first of the others.
            [op]: (...args: unknown[]) => {
              const made = args.some(a => /[\\/]d[\\/]x$/.test(String(a)))
              if (swapped || !made) return
              swapped = true
              nodeFs.rmdirSync(cwd + '/d')
              nodeFs.symlinkSync(out, cwd + '/d', 'junction')
            },
          },
        )
        assert.equal(swapped, true)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], [
          'TAR_ENTRY_ERROR',
          'TAR_SYMLINK_ERROR: Cannot extract through symbolic link',
          { name: 'SymlinkError', symlink: cwd + '/d' },
        ])
        // The extraction wrote no content through the link.
        if (type === 'File') assert.equal(read(out, 'x'), '')
        assert.equal(read(cwd, 'e/after'), 'after')
      })
    }
  }
})

// The extraction checked each parent directory of each entry two
// times, so the cost of an archive that repeats one deep path grew
// with the square of the depth. GHSA-3p46-7fcv-8jh8.
describe('directories that the extraction checked before', () => {
  const lstats = (calls: unknown[][]) =>
    calls.filter(c => c[0] === 'lstat').length

  for (const mode of modes) {
    test(`entries in one deep directory, ${mode}`, async () => {
      const cwd = testdir({})
      const deep = 'a/'.repeat(30)
      const count = 200
      const { warnings, calls } = await runExtract(
        mode,
        { cwd },
        cat(
          ...Array.from({ length: count }, (_, i) =>
            ent({ path: `${deep}f${i}`, type: 'File' }, 'x'),
          ),
          hard('link', deep + 'f0'),
          link(deep + 'symlink', 'f0'),
          EOA,
        ),
        {},
      )
      assert.deepEqual(warnings, [])
      assert.equal(read(cwd, deep, 'f199'), 'x')
      assert.equal(read(cwd, 'link'), 'x')
      assert.equal(read(cwd, deep, 'symlink'), 'x')
      // An entry needs 60 calls for the 30 directories if none of
      // them is known. That is so for the first entry, and for the
      // 15 entries that can start at the same time. Each other entry
      // needs 4 at most.
      const n = lstats(calls)
      assert(n < 16 * 60 + 4 * (count + 2), `${n} lstat calls`)
    })

    test(`directories below a known directory, ${mode}`, async () => {
      const cwd = testdir({})
      const deep = 'a/'.repeat(30)
      const count = 100
      const { warnings, calls } = await runExtract(
        mode,
        { cwd },
        cat(
          ...Array.from({ length: count }, (_, i) =>
            ent({ path: `${deep}b${i}/f`, type: 'File' }, 'x'),
          ),
          EOA,
        ),
        {},
      )
      assert.deepEqual(warnings, [])
      assert.equal(read(cwd, deep, 'b99/f'), 'x')
      const n = lstats(calls)
      // Entries that start at the same time do the same checks.
      assert(n < 32 * 60 + 6 * count, `${n} lstat calls`)
    })

    for (const platform of ['posix', 'win32'] as const) {
      const skip =
        platform === 'posix' && isWindows && 'the cwd has a drive letter'
      test(
        `a removed directory keeps the other directories known, ${platform}, ${mode}`,
        {
          skip,
        },
        async () => {
          const cwd = testdir({})
          const deep = 'a/'.repeat(30)
          const count = 100
          const { warnings, calls } = await runExtract(
            mode,
            { cwd, platform, jobs: 1 },
            cat(
              ...Array.from({ length: count }, (_, i) => [
                dir(`t${i}/`),
                ent({ path: `t${i}`, type: 'File' }, 'y'),
                ent({ path: `${deep}f${i}`, type: 'File' }, 'x'),
              ]).flat(),
              EOA,
            ),
            {},
          )
          assert.deepEqual(warnings, [])
          assert.equal(read(cwd, 't99'), 'y')
          assert.equal(read(cwd, deep, 'f99'), 'x')
          // The 30 directories need 60 calls one time. Then the entries
          // of one turn need 6 at most.
          const n = lstats(calls)
          assert(n < 60 + 6 * count, `${n} lstat calls`)
        },
      )
    }

    // A different process moves a parent directory, and puts a
    // symbolic link to a different directory in its place.
    test(`a known directory behind a new symbolic link, ${mode}`, async () => {
      const top = testdir({ in: {}, out: { e: {} } })
      const cwd = resolve(top, 'in')
      const out = resolve(top, 'out')
      let swapped = false
      const { warnings } = await runExtract(
        mode,
        { cwd, jobs: 1 },
        cat(
          ent({ path: 'd/e/one', type: 'File' }, 'one'),
          ent({ path: 'd/e/two', type: 'File' }, 'two'),
          ent({ path: 'd/e/three', type: 'File' }, 'three'),
          EOA,
        ),
        {
          open: (...args: unknown[]) => {
            if (!/[\\/]d[\\/]e[\\/]two$/.test(String(args[0]))) return
            swapped = true
            nodeFs.renameSync(cwd + '/d', top + '/moved')
            nodeFs.symlinkSync(out, cwd + '/d', 'junction')
          },
        },
      )
      assert.equal(swapped, true)
      assert.match(brief(warnings), [
        [
          'TAR_ENTRY_ERROR',
          'TAR_SYMLINK_ERROR: Cannot extract through symbolic link',
        ],
        [
          'TAR_ENTRY_ERROR',
          'TAR_SYMLINK_ERROR: Cannot extract through symbolic link',
        ],
      ])
      assert.match(warnings[0]?.[2], { symlink: cwd + '/d' })
      assert.equal(read(top, 'moved/e/one'), 'one')
      // The extraction wrote no content through the link.
      assert.equal(read(out, 'e/two'), '')
      assert.deepEqual(nodeFs.readdirSync(out + '/e'), ['two'])
    })

    test(`the lstat of a known directory fails, ${mode}`, async () => {
      const cwd = testdir({})
      let count = 0
      const { warnings } = await runExtract(
        mode,
        { cwd, jobs: 1 },
        cat(
          ent({ path: 'd/e/one', type: 'File' }, 'one'),
          ent({ path: 'd/e/two', type: 'File' }, 'two'),
          EOA,
        ),
        {
          // The first entry makes `d/e`, and then checks it. The
          // third call is the check of the known directory.
          lstat: (path: unknown) => {
            if (/[\\/]d[\\/]e$/.test(String(path)) && ++count === 3) {
              throw new Error('lstat fails')
            }
          },
        },
      )
      assert.deepEqual(warnings, [])
      assert(count > 3)
      assert.equal(read(cwd, 'd/e/two'), 'two')
    })

    test(`the archive replaces a known directory with a link, ${mode}`, async () => {
      const cwd = testdir({})
      const { warnings } = await runExtract(
        mode,
        { cwd },
        cat(
          ent({ path: 't/x', type: 'File' }, 'x'),
          dir('d/e/'),
          dir('d/e/'),
          link('d/e', '../t'),
          ent({ path: 'd/e/y', type: 'File' }, 'y'),
          ent({ path: 'd/z', type: 'File' }, 'z'),
          EOA,
        ),
      )
      assert.match(brief(warnings), [
        [
          'TAR_ENTRY_ERROR',
          'TAR_SYMLINK_ERROR: Cannot extract through symbolic link',
        ],
      ])
      assert.deepEqual(nodeFs.readdirSync(cwd + '/t'), ['x'])
      assert.equal(read(cwd, 'd/z'), 'z')
    })

    for (const platform of ['posix', 'win32'] as const) {
      test(`a directory is removed, ${platform}, ${mode}`, async () => {
        const { fs, fsSync, nodes } = memFs('/root')
        nodes.set('/root/d', null)
        const opt = {
          cwd: '/root',
          platform,
          input: cat(link('d', 't'), EOA),
        }
        if (mode === 'sync') extractSync({ ...opt, fs: fsSync })
        else await extract({ ...opt, fs })
        assert.deepEqual([...nodes.keys()], ['/root', '/root/d'])
      })
    }
  }
})

// On Windows, an open with O_EXCL follows a symbolic link whose
// target does not exist, and makes the target. GHSA-h4px-73qx-fmc4.
describe('a symbolic link to no file, at the path of a file entry', () => {
  const data = cat(ent({ path: 'f', type: 'File' }, 'data'), EOA)
  // The directory `cwd` with the link `f` to a path that does not
  // exist, outside of `cwd`.
  const linked = () => {
    const root = testdir({ cwd: {} })
    const cwd = resolve(root, 'cwd')
    const target = resolve(root, 'target.txt')
    nodeFs.symlinkSync(target, resolve(cwd, 'f'))
    return { cwd, target }
  }

  for (const mode of modes) {
    for (const opt of [{}, { unlink: true }, { newer: true }]) {
      const name = `${JSON.stringify(opt)}, ${mode}`
      test(`the link is replaced, and no target is made, ${name}`, async () => {
        const { cwd, target } = linked()
        const { warnings } = await runExtract(mode, { cwd, ...opt }, data)
        assert.deepEqual(warnings, [])
        assert.equal(nodeFs.existsSync(target), false)
        assert.equal(nodeFs.lstatSync(resolve(cwd, 'f')).isFile(), true)
        assert.equal(read(cwd, 'f'), 'data')
      })
    }

    test(`the keep option keeps the link, and no target is made, ${mode}`, async () => {
      const { cwd, target } = linked()
      await runExtract(mode, { cwd, keep: true }, data)
      assert.equal(nodeFs.existsSync(target), false)
      assert.equal(
        nodeFs.lstatSync(resolve(cwd, 'f')).isSymbolicLink(),
        true,
      )
    })

    test(`the link and the file are in one archive, ${mode}`, async () => {
      const cwd = testdir({})
      const both = cat(link('f', 'target.txt'), data)
      const { warnings } = await runExtract(mode, { cwd }, both)
      assert.deepEqual(warnings, [])
      assert.deepEqual(nodeFs.readdirSync(cwd), ['f'])
      assert.equal(nodeFs.lstatSync(resolve(cwd, 'f')).isFile(), true)
      assert.equal(read(cwd, 'f'), 'data')
    })
  }
})

// The platform 'posix' and a file system in memory, so that each
// result of the open with O_EXCL occurs on each system.
describe('the open with O_EXCL, in memory', () => {
  const constants = {
    O_CREAT: 1,
    O_TRUNC: 2,
    O_WRONLY: 4,
    O_EXCL: 8,
    O_NOFOLLOW: 16,
  }
  // The first entry has no mode, so the open gets the default mode.
  const data = cat(
    ent({ path: 'new', type: 'File', mode: undefined }, 'new'),
    ent({ path: 'old', type: 'File' }, 'new'),
    ent({ path: 'bad', type: 'File' }, 'new'),
    EOA,
  )

  for (const mode of modes) {
    test(mode, async () => {
      const { fs, fsSync, nodes } = memFs('/')
      nodes.set('/old', 'old')
      const opens: unknown[][] = []
      const check = (path: string, flag: unknown) => {
        opens.push([path, flag])
        const code =
          path === '/bad'
            ? 'EACCES'
            : Number(flag) & constants.O_EXCL && nodes.has(path)
              ? 'EEXIST'
              : undefined
        if (code) throw Object.assign(new Error(code), { code })
      }
      const warnings: unknown[] = []
      const opt = {
        cwd: '/',
        platform: 'posix',
        input: data,
        onwarn: (code: string) => warnings.push(code),
      } as const
      if (mode === 'sync') {
        extractSync({
          ...opt,
          fs: {
            ...fsSync,
            constants,
            openSync: (path, flag, m) => {
              check(path, flag)
              return fsSync.openSync(path, flag, m)
            },
          },
        })
      } else {
        await extract({
          ...opt,
          fs: {
            ...fs,
            constants,
            open: async (path, flag, m) => {
              check(path, flag)
              return fs.open(path, flag, m)
            },
          },
        })
      }
      assert.deepEqual(warnings, ['TAR_ENTRY_ERROR'])
      // The async entries do not open in the order of the archive.
      assert.deepEqual(opens.map(String).sort(), [
        '/bad,31',
        '/new,31',
        '/old,23',
        '/old,31',
      ])
      assert.deepEqual(Object.fromEntries(nodes), {
        '/': null,
        '/new': 'new',
        '/old': 'new',
      })
    })
  }
})
