#!/usr/bin/env node
// Measure the cost of the `bigint` option on each stat call of
// `create()`.
//
// Usage: node scripts/benchmark/bigint-stats.js [--rounds=N]
//
// Part 1 times the stat calls of Node.js alone, with and without the
// option. Part 2 times `create()` with four file systems:
//
// - numbers: `node:fs`. The stats have numbers. On NTFS, most `ino`
//   numbers are not safe integers, so `create()` adds calls with the
//   option for each file.
// - wrapped: `node:fs` behind the wrapper functions that the next two
//   use, with no change. The ratios compare with this one, so that
//   they do not show the cost of the wrappers.
// - lossy: `node:fs`, with `ino` numbers that are not safe integers.
//   This is a model of NTFS for a system that has exact numbers.
// - bigint: each stat call has the option. The result becomes a stat
//   with numbers, and `create()` adds no call. This is a model of a
//   `create()` that always uses the option.
//
// Each round runs each file system one time, so that system noise
// affects all of them equally. The report shows the median time.

import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import * as nodeFs from 'node:fs'
import * as nodeFsPromises from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const work = resolve(root, '.benchmark')
const arg = (name, def) => {
  const p = `--${name}=`
  const a = process.argv.find(a => a.startsWith(p))
  return a ? a.slice(p.length) : def
}
const rounds = Number(arg('rounds', '15'))

const { create, createSync } = await import(
  String(pathToFileURL(resolve(root, 'dist/esm/server/index.min.js')))
)

// Many small files, so that the stat calls are a large part of the
// time.
const DIRS = 300
const FILES = 20
const fixture = resolve(work, 'fixtures', 'stats')
if (!existsSync(fixture)) {
  for (let d = 0; d < DIRS; d++) {
    const sub = resolve(fixture, 'tree', `pkg-${d}`, 'lib')
    mkdirSync(sub, { recursive: true })
    for (let f = 0; f < FILES; f++) {
      writeFileSync(resolve(sub, `file-${f}.txt`), 'x'.repeat(1024))
    }
  }
}
const paths = []
const walk = dir => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, e.name)
    paths.push(p)
    if (e.isDirectory()) walk(p)
  }
}
walk(fixture)

const BIG = { bigint: true }
// Keep the low 53 bits, so that the number is a safe integer. One
// object always gives the same number.
const MASK = (1n << 53n) - 1n
// The stat with numbers that `create()` uses, from a `bigint` stat.
const toNumbers = b => ({
  isFile: () => b.isFile(),
  isDirectory: () => b.isDirectory(),
  isSymbolicLink: () => b.isSymbolicLink(),
  dev: Number(b.dev & MASK),
  ino: Number(b.ino & MASK),
  nlink: Number(b.nlink),
  mode: Number(b.mode),
  uid: Number(b.uid),
  gid: Number(b.gid),
  size: Number(b.size),
  mtime: b.mtime,
  atime: b.atime,
  ctime: b.ctime,
})
// An `ino` number that is not a safe integer. One object always gives
// the same number.
const toLossy = stat => {
  stat.ino += 2 ** 60
  return stat
}

// A file system that gives `change(stat)` for each stat call with no
// option. `big` is true if the call to Node.js has the option.
const over = (change, big) => {
  const opt = big ? BIG : undefined
  const one = (stat, option) => (option ? stat : change(stat))
  return {
    async: {
      ...nodeFsPromises,
      lstat: async (p, option) =>
        one(await nodeFsPromises.lstat(p, option ?? opt), option),
      stat: async (p, option) =>
        one(await nodeFsPromises.stat(p, option ?? opt), option),
      open: async (p, flags, mode) => {
        const handle = await nodeFsPromises.open(p, flags, mode)
        return {
          read: (...a) => handle.read(...a),
          write: (...a) => handle.write(...a),
          close: () => handle.close(),
          stat: async option =>
            one(await handle.stat(option ?? opt), option),
        }
      },
    },
    sync: {
      ...nodeFs,
      lstatSync: (p, option) =>
        one(nodeFs.lstatSync(p, option ?? opt), option),
      statSync: (p, option) =>
        one(nodeFs.statSync(p, option ?? opt), option),
      fstatSync: (fd, option) =>
        one(nodeFs.fstatSync(fd, option ?? opt), option),
    },
  }
}
const systems = {
  numbers: { async: undefined, sync: undefined },
  wrapped: over(stat => stat, false),
  lossy: over(toLossy, false),
  bigint: over(toNumbers, true),
}

const median = list => {
  const s = list.toSorted((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}
const ms = start => Number(process.hrtime.bigint() - start) / 1e6

// Part 1: the stat calls alone.
const fd = openSync(paths[paths.length - 1], 'r')
const calls = {
  lstatSync: () => {
    for (const p of paths) lstatSync(p)
  },
  'lstatSync, bigint': () => {
    for (const p of paths) lstatSync(p, BIG)
  },
  'lstatSync, bigint, to numbers': () => {
    for (const p of paths) toNumbers(lstatSync(p, BIG))
  },
  fstatSync: () => {
    for (let i = 0; i < paths.length; i++) fstatSync(fd)
  },
  'fstatSync, bigint': () => {
    for (let i = 0; i < paths.length; i++) fstatSync(fd, BIG)
  },
  lstat: async () => {
    for (const p of paths) await nodeFsPromises.lstat(p)
  },
  'lstat, bigint': async () => {
    for (const p of paths) await nodeFsPromises.lstat(p, BIG)
  },
  'lstat, bigint, to numbers': async () => {
    for (const p of paths) toNumbers(await nodeFsPromises.lstat(p, BIG))
  },
}
const callTimes = Object.fromEntries(
  Object.keys(calls).map(name => [name, []]),
)
for (let r = 0; r <= rounds; r++) {
  for (const [name, fn] of Object.entries(calls)) {
    const start = process.hrtime.bigint()
    await fn()
    // The first round warms up the code and the file cache.
    if (r > 0) callTimes[name].push(ms(start))
  }
}
closeSync(fd)
console.log(
  `node ${process.version}, ${process.platform} ${process.arch}, ` +
    `${paths.length} paths, ${rounds} rounds`,
)
const sample = lstatSync(paths[0])
console.log(
  `the ino number of the first path is ${
    Number.isSafeInteger(sample.ino) ? '' : 'not '
  }a safe integer`,
)
console.table(
  Object.entries(callTimes).map(([name, times]) => ({
    call: name,
    'us for each call': ((median(times) * 1000) / paths.length).toFixed(2),
  })),
)

// Part 2: `create()` with each file system.
const cases = {
  'create async': (fs, out) =>
    create({ cwd: fixture, file: `${out}/a.tar`, fs: fs.async }, ['tree']),
  'create sync': (fs, out) =>
    createSync({ cwd: fixture, file: `${out}/a.tar`, fs: fs.sync }, [
      'tree',
    ]),
}
const rows = []
for (const [caseName, fn] of Object.entries(cases)) {
  const times = Object.fromEntries(
    Object.keys(systems).map(name => [name, []]),
  )
  const names = Object.keys(systems)
  for (let r = 0; r <= rounds; r++) {
    // Each round starts with a different file system.
    const order = names.map((_, i) => names[(i + r) % names.length])
    for (const name of order) {
      const out = mkdtempSync(resolve(work, 'out-'))
      try {
        const start = process.hrtime.bigint()
        await fn(systems[name], out)
        if (r > 0) times[name].push(ms(start))
      } finally {
        rmSync(out, { recursive: true, force: true })
      }
    }
  }
  const wrapped = median(times.wrapped)
  const row = { case: caseName }
  for (const name of names) {
    const t = median(times[name])
    row[`${name} ms`] = t.toFixed(1)
    if (name === 'lossy' || name === 'bigint') {
      row[`${name} ratio`] = (t / wrapped).toFixed(3)
    }
  }
  rows.push(row)
}
console.table(rows)
