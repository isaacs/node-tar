import type { ExtractStats } from './fs.js'
import { normalizeUnicode } from './normalize-unicode.js'

type Node = { dev: unknown; ino: unknown; kids?: Level }

/**
 * The directories of one directory, by name. `forms` has the names
 * for each `normalizeUnicode` form, so that `remove()` does not read
 * each name of the level.
 */
class Level extends Map<string, Node> {
  forms = new Map<string, Set<string>>()
}

// The record is emptied when it gets this many directories, so that
// an archive with many directories does not use much memory.
const MAX = 32768

// `remove()` empties the record when the names at the levels of its
// path have more than this many other forms. The work of one call
// then has a limit.
const MAX_FORMS = 64

/**
 * The directories that one extraction found with no symbolic link in
 * their path, with the device number and the inode number of each.
 *
 * The extraction checks each part of the path to an entry. Without
 * this record, it checks the same directories again for each entry,
 * and the cost of one check grows with the square of the depth.
 *
 * A directory of the record is never used with no check. The
 * extraction calls `lstat` for the deepest known directory of a
 * path. If the result is a directory with the same numbers, the
 * parts of the path down to it need no check. A directory has only
 * one path, so the same directory at this path means that it was not
 * moved, and that no part of the path is a new symbolic link to a
 * different directory.
 *
 * A path is a list of the names from the extraction directory down.
 */
export class KnownDirs {
  #kids = new Level()
  #size = 0

  /** The deepest known directory of a path, and its count of parts. */
  find(parts: string[]): (Node & { depth: number }) | undefined {
    let kids: Level | undefined = this.#kids
    let found: Node | undefined
    let depth = 0
    for (; kids && depth < parts.length; depth++) {
      const node = kids.get(parts[depth] as string)
      if (!node) break
      found = node
      kids = node.kids
    }
    return found && { ...found, depth }
  }

  /**
   * Record the directory at the first `depth` parts. It is not
   * recorded if its parent is not known, or if the `lstat` result
   * has no inode number, or the number 0.
   */
  add(parts: string[], depth: number, st: ExtractStats): void {
    const { dev, ino } = st
    if (!ino) return
    let kids = this.#kids
    for (let i = 0; i < depth - 1; i++) {
      const node = kids.get(parts[i] as string)
      if (!node) return
      kids = node.kids ??= new Level()
    }
    const name = parts[depth - 1] as string
    const old = kids.get(name)
    if (old && old.dev === dev && old.ino === ino) return
    if (++this.#size > MAX) return this.clear()
    kids.set(name, { dev, ino })
    const form = normalizeUnicode(name)
    const names = kids.forms.get(form)
    if (names) names.add(name)
    else kids.forms.set(form, new Set([name]))
  }

  /** Remove the directory at this path, and those below it. */
  forget(parts: string[]): void {
    let kids: Level | undefined = this.#kids
    for (let i = 0; kids && i < parts.length - 1; i++) {
      kids = kids.get(parts[i] as string)?.kids
    }
    const name = parts.at(-1) as string
    if (kids?.delete(name)) {
      kids.forms.get(normalizeUnicode(name))?.delete(name)
    }
  }

  /**
   * Remove each directory whose path can be this path in a file
   * system that ignores case or Unicode form, and those below it.
   * If the path has many such forms, the record is emptied.
   */
  remove(parts: string[]): void {
    const last = parts.length - 1
    let levels = [this.#kids]
    let others = 0
    for (let i = 0; i <= last; i++) {
      const form = normalizeUnicode(parts[i] as string)
      const next: Level[] = []
      for (const kids of levels) {
        const names = kids.forms.get(form)
        if (!names?.size) continue
        others += names.size - 1
        if (others > MAX_FORMS) return this.clear()
        for (const name of names) {
          if (i === last) kids.delete(name)
          else {
            const below = kids.get(name)?.kids
            if (below) next.push(below)
          }
        }
        if (i === last) kids.forms.delete(form)
      }
      levels = next
    }
  }

  clear(): void {
    this.#kids = new Level()
    this.#size = 0
  }
}
