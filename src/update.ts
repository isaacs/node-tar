import type { WithAliases } from './dealias.js'
import type { CreateStats } from './fs.js'
import type { ReplaceOptions, ReplaceOptionsSync } from './options.js'
import type { PackInput, PackInputSync } from './pack.js'
import type { EntryData } from './read-entry.js'
import { replace, replaceSync } from './replace.js'
import { stripDotSlash } from './strip-dot-slash.js'

// Add a filter that refuses a path that is not newer than the entry
// of the same path in the archive. The filter accepts each directory
// of the file system: a file in a directory can be newer than the
// directory, and the pack reads a directory only if it adds it.

// A ustar header has the time in whole seconds. A file is not newer
// than such an entry if only the part below one second differs.
// Floor, because `%` truncates a negative time toward zero.
const isNewer = (file: Date, archived: Date) => {
  const a = archived.getTime()
  const f = file.getTime()
  return (a % 1000 === 0 ? Math.floor(f / 1000) * 1000 : f) > a
}

/** The mtime stored for `path`, or for that path with one leading `./`. */
export const cachedMtime = (
  cache: Map<string, Date>,
  path: string,
): Date | undefined => {
  const key = stripDotSlash(path)
  return (
    cache.get(path) ??
    cache.get(key) ??
    (key.charAt(0) === '/' ? undefined : cache.get('./' + key))
  )
}

const newer = <
  E extends EntryData,
  O extends { mtimeCache?: Map<string, Date> },
>(
  opt: O & { filter?: (path: string, entry: CreateStats | E) => boolean },
): O => {
  const { filter } = opt
  const mtimeCache = opt.mtimeCache ?? new Map<string, Date>()
  return {
    ...opt,
    mtimeCache,
    filter: (path: string, entry: CreateStats | E) => {
      if (filter && !filter(path, entry)) return false
      if ('isDirectory' in entry && entry.isDirectory()) return true
      const archived = cachedMtime(mtimeCache, path)
      return !archived || !entry.mtime || isNewer(entry.mtime, archived)
    },
  }
}

/**
 * The same as `replace`, but a file is added only if it is newer than
 * the last entry of the archive that has its path. A directory is
 * always added, and each path in it is checked.
 */
export const update = (
  opt: WithAliases<ReplaceOptions>,
  files: PackInput[],
): Promise<void> => replace(newer(opt), files)

/** The sync form of `update`. */
export const updateSync = (
  opt: WithAliases<ReplaceOptionsSync>,
  files: PackInputSync[],
): void => replaceSync(newer(opt), files)
