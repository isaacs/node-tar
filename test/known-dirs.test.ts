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

test('remove ignores the case and the Unicode form', () => {
  const known = new KnownDirs()
  addAll(known, 'a/caf\u00e9/c', 10)
  addAll(known, 'A/CAFE\u0301/d', 20)
  known.add(p('a/other'), 2, st(30))
  known.remove(p('a/Cafe\u0301/x'))
  known.remove(p('a/c'))
  assert.match(known.find(p('a/caf\u00e9/c')), { depth: 3 })
  known.remove(p('a/Cafe\u0301'))
  assert.match(known.find(p('a/caf\u00e9/c')), { depth: 1 })
  assert.match(known.find(p('A/CAFE\u0301/d')), { depth: 1 })
  assert.match(known.find(p('a/other')), { depth: 2 })
})

test('remove after forget, and below a directory with none in it', () => {
  const known = new KnownDirs()
  addAll(known, 'a/b', 10)
  known.remove(p('a/b/c'))
  known.forget(p('a/b'))
  known.remove(p('A/B'))
  assert.match(known.find(p('a/b')), { depth: 1 })
  known.add(p('a/b'), 2, st(11))
  known.remove(p('A/B'))
  assert.match(known.find(p('a/b')), { depth: 1 })
})

// GHSA-23fc-gqmc-76f3
test('remove does not read each name of a level', () => {
  const known = new KnownDirs()
  // A name this long is normalized again each time.
  const long = 'x'.repeat(300)
  const count = 500
  for (let i = 0; i < count; i++) known.add([long + i], 1, st(i + 1))
  const { normalize } = String.prototype
  let calls = 0
  String.prototype.normalize = function (form) {
    calls++
    return normalize.call(this, form)
  }
  try {
    for (let i = 0; i < count; i++) known.remove([long + i])
  } finally {
    String.prototype.normalize = normalize
  }
  assert.equal(calls, count)
  assert.equal(known.find([long + 0]), undefined)
})

test('remove empties the record if a path has many forms', () => {
  const known = new KnownDirs()
  // The case forms of a name of 7 letters: 128 names.
  const forms = Array.from({ length: 128 }, (_, i) =>
    i
      .toString(2)
      .padStart(7, '0')
      .replaceAll('0', 'a')
      .replaceAll('1', 'A'),
  )
  const fill = (n: number) => {
    known.clear()
    known.add(['other'], 1, st(1))
    forms.slice(0, n).forEach((name, i) => {
      known.add([name], 1, st(i + 10))
      known.add([name, 'x'], 2, st(i + 1000))
    })
  }
  fill(65)
  known.remove(['aaaaaaa', 'X'])
  assert.match(known.find([forms[64] as string, 'x']), { depth: 1 })
  assert.match(known.find(['other']), { depth: 1 })
  fill(66)
  known.remove(['aaaaaaa', 'X'])
  assert.equal(known.find([forms[0] as string]), undefined)
  assert.equal(known.find(['other']), undefined)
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
