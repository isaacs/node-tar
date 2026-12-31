import type { ExtractStats } from './fs.js'
import { normalizeUnicode } from './normalize-unicode.js'

type Node = { dev: unknown; ino: unknown; kids?: Map<string, Node> }

// The record is emptied when it gets this many directories, so that
// an archive with many directories does not use much memory.
const MAX = 32768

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
  #kids = new Map<string, Node>()
  #size = 0

  /** The deepest known directory of a path, and its count of parts. */
  find(parts: string[]): (Node & { depth: number }) | undefined {
    let kids: Map<string, Node> | undefined = this.#kids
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
      kids = node.kids ??= new Map<string, Node>()
    }
    const name = parts[depth - 1] as string
    const old = kids.get(name)
    if (old && old.dev === dev && old.ino === ino) return
    if (++this.#size > MAX) return this.clear()
    kids.set(name, { dev, ino })
  }

  /** Remove the directory at this path, and those below it. */
  forget(parts: string[]): void {
    let kids: Map<string, Node> | undefined = this.#kids
    for (let i = 0; kids && i < parts.length - 1; i++) {
      kids = kids.get(parts[i] as string)?.kids
    }
    kids?.delete(parts.at(-1) as string)
  }

  /**
   * Remove each directory whose path can be this path in a file
   * system that ignores case or Unicode form, and those below it.
   */
  remove(parts: string[]): void {
    this.#remove(this.#kids, parts.map(normalizeUnicode), 0)
  }

  #remove(kids: Map<string, Node>, parts: string[], i: number): void {
    for (const [name, node] of kids) {
      if (normalizeUnicode(name) !== parts[i]) continue
      if (i === parts.length - 1) kids.delete(name)
      else if (node.kids) this.#remove(node.kids, parts, i + 1)
    }
  }

  clear(): void {
    this.#kids = new Map<string, Node>()
    this.#size = 0
  }
}
