import { assert, test } from 'ubqtest'
import { stripDotSlash } from '../src/strip-dot-slash.js'

test('one leading ./ is the same path', () => {
  const name = 'n'.repeat(100)
  assert.equal(stripDotSlash('./' + name), name)
  assert.equal(stripDotSlash(name), name)
  assert.equal(stripDotSlash('./a'), 'a')
  // `.//q` is not `./` plus a name. Dropping the dot would leave `/q`.
  assert.equal(stripDotSlash('.//q'), './/q')
  assert.equal(stripDotSlash('./'), './')
  assert.equal(stripDotSlash(''), '')
  assert.equal(stripDotSlash('/q'), '/q')
  assert.equal(stripDotSlash('././x'), './x')
})
