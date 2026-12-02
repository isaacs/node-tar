// A name of 100 bytes is stored with the ustar prefix `.`, so the
// parsed path is `./` plus the name. That is the same path.
// `.//q` is not that form. Dropping the dot would leave `/q`.
export const stripDotSlash = (path: string) =>
  path.length > 2 && path.startsWith('./') && path.charAt(2) !== '/' ?
    path.slice(2)
  : path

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
