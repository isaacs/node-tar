// A name of 100 bytes is stored with the ustar prefix `.`, so the
// parsed path is `./` plus the name. That is the same path.
// `.//q` is not that form. Dropping the dot would leave `/q`.
export const stripDotSlash = (path: string) =>
  path.length > 2 && path.startsWith('./') && path.charAt(2) !== '/'
    ? path.slice(2)
    : path
