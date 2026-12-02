#!/usr/bin/env node
// Measure the cost of the `bigint` option of `create()`.
//
// Usage: node scripts/benchmark/bigint-stats.js [--rounds=N]
//
// Part 1 times the stat calls of Node.js alone, with and without the
// option. Part 2 times `create()` in these cases:
//
// - numbers: `bigint: false`. On NTFS, most `ino` numbers are not
//   safe integers, so `create()` adds calls for each file.
// - bigint: `bigint: true`.
// - numbers, filter and bigint, filter: the same, with a `filter`.
//   With the option, `create()` makes a stat with numbers for it.
// - wrapped: `bigint: false`, and `node:fs` behind the wrapper
//   functions that the next case uses, with no change.
// - lossy: `bigint: false`, with `ino` numbers that are not safe
//   integers. This is a model of NTFS for a system that has exact
//   numbers.
//
// Each round runs each case one time, so that system noise affects
// all of them equally. The report shows the median time, and the
// ratio to the case that it compares with.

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
// An `ino` number that is not a safe integer. One object always gives
// the same number.
const toLossy = stat => {
  stat.ino += 2 ** 60
  return stat
}

// A file system that gives `change(stat)` for each stat call with no
// option.
const over = change => {
  const opt = undefined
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
const plain = { async: undefined, sync: undefined }
const filter = () => true
// The file system and the options of each case, and the case that it
// compares with.
const systems = {
  numbers: { fs: plain, opt: { bigint: false } },
  bigint: { fs: plain, opt: { bigint: true }, base: 'numbers' },
  'numbers, filter': { fs: plain, opt: { bigint: false, filter } },
  'bigint, filter': {
    fs: plain,
    opt: { bigint: true, filter },
    base: 'numbers, filter',
  },
  wrapped: { fs: over(stat => stat), opt: { bigint: false } },
  lossy: { fs: over(toLossy), opt: { bigint: false }, base: 'wrapped' },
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

// Part 2: `create()` in each case.
const cases = {
  'create async': ({ fs, opt }, out) =>
    create({ ...opt, cwd: fixture, file: `${out}/a.tar`, fs: fs.async }, [
      'tree',
    ]),
  'create sync': ({ fs, opt }, out) =>
    createSync(
      { ...opt, cwd: fixture, file: `${out}/a.tar`, fs: fs.sync },
      ['tree'],
    ),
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
  for (const name of names) {
    const t = median(times[name])
    const { base } = systems[name]
    rows.push({
      case: `${caseName}: ${name}`,
      ms: t.toFixed(1),
      ratio: base ? (t / median(times[base])).toFixed(3) : '',
      to: base ?? '',
    })
  }
}
console.table(rows)
