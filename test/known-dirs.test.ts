import { assert, test } from 'ubqtest'
import type { ExtractStats } from '../src/fs.js'
import { KnownDirs } from '../src/known-dirs.js'

const st = (ino?: number, dev = 1) => ({ dev, ino }) as ExtractStats
const p = (path: string) => path.split('/')
// Record each directory of the path, with the inode numbers from
// `ino` up.
const addAll = (known: KnownDirs, path: string, ino: number) => {
  const parts = p(path)
  parts.forEach((_, i) => known.add(parts, i + 1, st(ino + i)))
}

test('find gives the deepest known directory', () => {
  const known = new KnownDirs()
  assert.equal(known.find(p('a/b')), undefined)
  addAll(known, 'a/b/c', 10)
  assert.match(known.find(p('a/b/c/d/e')), { depth: 3, dev: 1, ino: 12 })
  assert.match(known.find(p('a/b')), { depth: 2, ino: 11 })
  assert.match(known.find(p('a/x/c')), { depth: 1, ino: 10 })
  assert.equal(known.find(p('x/a/b')), undefined)
  assert.equal(known.find([]), undefined)
})

test('a directory is not recorded if its parent is not known', () => {
  const known = new KnownDirs()
  known.add(p('a/b'), 2, st(11))
  assert.equal(known.find(p('a/b')), undefined)
})

test('a directory with no inode number is not recorded', () => {
  const known = new KnownDirs()
  known.add(p('a'), 1, st())
  known.add(p('a'), 1, st(0))
  assert.equal(known.find(p('a')), undefined)
})

test('a different directory at a known path replaces the record', () => {
  const known = new KnownDirs()
  addAll(known, 'a/b', 10)
  known.add(p('a'), 1, st(10))
  assert.match(known.find(p('a/b')), { depth: 2 })
  known.add(p('a'), 1, st(10, 2))
  assert.match(known.find(p('a/b')), { depth: 1, dev: 2 })
  known.add(p('a'), 1, st(20, 2))
  assert.match(known.find(p('a/b')), { depth: 1, ino: 20 })
})

test('forget removes the directory and those below it', () => {
  const known = new KnownDirs()
  addAll(known, 'a/b/c', 10)
  known.forget(p('x/y'))
  known.forget(p('a/B'))
  assert.match(known.find(p('a/b/c')), { depth: 3 })
  known.forget(p('a/b'))
  assert.match(known.find(p('a/b/c')), { depth: 1 })
  known.forget(p('a'))
  assert.equal(known.find(p('a/b/c')), undefined)
})

test('remove finds each path of a directory by its numbers', () => {
  const known = new KnownDirs()
  addAll(known, 'a/b/c', 10)
  // A different name of the directory `a/b`, such as a different
  // case or a short name.
  known.add(p('a/B~1'), 2, st(11))
  known.add(p('a/other'), 2, st(30))
  known.remove(st(99))
  known.remove(st(11, 2))
  assert.match(known.find(p('a/b/c')), { depth: 3 })
  known.remove(st(11))
  assert.match(known.find(p('a/b/c')), { depth: 1 })
  assert.match(known.find(p('a/B~1')), { depth: 1 })
  assert.match(known.find(p('a/other')), { depth: 2 })
})

test('remove leaves a different directory at the same path', () => {
  const known = new KnownDirs()
  addAll(known, 'a/b', 10)
  known.add(p('a/b'), 2, st(20))
  known.remove(st(11))
  assert.match(known.find(p('a/b')), { depth: 2, ino: 20 })
  // The directory was below a directory that is not in the record
  // now.
  addAll(known, 'x/y', 40)
  known.forget(p('x'))
  addAll(known, 'x/y', 50)
  known.remove(st(41))
  assert.match(known.find(p('x/y')), { depth: 2, ino: 51 })
})

test('remove with no inode number empties the record', () => {
  const known = new KnownDirs()
  addAll(known, 'a/b', 10)
  known.remove(st())
  assert.equal(known.find(p('a/b')), undefined)
})

// GHSA-23fc-gqmc-76f3
test('remove does not read each name of the record', () => {
  const known = new KnownDirs()
  const count = 20000
  for (let i = 0; i < count; i++) known.add([`d${i}`], 1, st(i + 1))
  // The names are not read, so no name is compared or normalized.
  const { normalize } = String.prototype
  const get = Map.prototype.get
  let calls = 0
  String.prototype.normalize = function (form) {
    calls++
    return normalize.call(this, form)
  }
  Map.prototype.get = function (key) {
    calls++
    return get.call(this, key)
  }
  try {
    for (let i = 0; i < count; i++) known.remove(st(i + 1))
  } finally {
    String.prototype.normalize = normalize
    Map.prototype.get = get
  }
  assert(calls <= count * 2, `${calls} calls`)
  assert.equal(known.find(['d0']), undefined)
  assert.equal(known.find([`d${count - 1}`]), undefined)
})

test('the record is emptied when it is full', () => {
  const known = new KnownDirs()
  for (let i = 0; i < 32768; i++) known.add([`d${i}`], 1, st(i + 1))
  assert.match(known.find(['d0']), { depth: 1 })
  // A directory that is known is not counted again.
  known.add(['d0'], 1, st(1))
  assert.match(known.find(['d32767']), { depth: 1 })
  known.add(['more'], 1, st(-1))
  assert.equal(known.find(['d0']), undefined)
  assert.equal(known.find(['more']), undefined)
  known.add(['more'], 1, st(-1))
  assert.match(known.find(['more']), { depth: 1 })
})
