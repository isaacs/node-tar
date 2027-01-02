import type { ExtractStats } from './fs.js'

type Level = Map<string, Node>
type Node = {
  dev: unknown
  ino: unknown
  kids?: Level
  // The level that has this node, and the name of the node in it.
  up: Level
  name: string
}

// The record is emptied when it gets this many directories, so that
// an archive with many directories does not use much memory.
const MAX = 32768

const idOf = (st: ExtractStats) => `${st.dev}:${st.ino}`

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
  #kids: Level = new Map()
  // The nodes for each device number and inode number. A node stays
  // here after it leaves the record, until the record is emptied.
  #ids = new Map<string, Set<Node>>()
  #size = 0

  /** The deepest known directory of a path, and its count of parts. */
  find(
    parts: string[],
  ): { dev: unknown; ino: unknown; depth: number } | undefined {
    let kids: Level | undefined = this.#kids
    let found: Node | undefined
    let depth = 0
    for (; kids && depth < parts.length; depth++) {
      const node = kids.get(parts[depth] as string)
      if (!node) break
      found = node
      kids = node.kids
    }
    return found && { dev: found.dev, ino: found.ino, depth }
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
      kids = node.kids ??= new Map()
    }
    const name = parts[depth - 1] as string
    const old = kids.get(name)
    if (old && old.dev === dev && old.ino === ino) return
    if (++this.#size > MAX) return this.clear()
    const node = { dev, ino, up: kids, name }
    kids.set(name, node)
    const id = idOf(st)
    const nodes = this.#ids.get(id)
    if (nodes) nodes.add(node)
    else this.#ids.set(id, new Set([node]))
  }

  /** Remove the directory at this path, and those below it. */
  forget(parts: string[]): void {
    let kids: Level | undefined = this.#kids
    for (let i = 0; kids && i < parts.length - 1; i++) {
      kids = kids.get(parts[i] as string)?.kids
    }
    kids?.delete(parts.at(-1) as string)
  }

  /**
   * Remove the directory with this `lstat` result at each path that
   * it has in the record, and those below it. A directory can have
   * more than one path in a file system that ignores case or Unicode
   * form, or that has short names. If the result has no inode
   * number, the record is emptied.
   */
  remove(st: ExtractStats): void {
    if (!st.ino) return this.clear()
    const id = idOf(st)
    for (const node of this.#ids.get(id) ?? []) {
      if (node.up.get(node.name) === node) node.up.delete(node.name)
    }
    this.#ids.delete(id)
  }

  clear(): void {
    this.#kids = new Map()
    this.#ids = new Map()
    this.#size = 0
  }
}
