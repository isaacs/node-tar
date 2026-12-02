// A name of 100 bytes is stored with the ustar prefix `.`, so the
// parsed path is `./` plus the name. That is the same path.
export const stripDotSlash = (path: string) =>
  path.startsWith('./') ? path.slice(2) : path
