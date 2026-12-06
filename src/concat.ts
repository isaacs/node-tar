/** Copy the parts into one new array. */
export const concat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  // `slice()` of a Node.js `Buffer` is not a copy. It shares the
  // memory of the `Buffer`, and that memory can hold other data.
  if (parts.length === 1) return new Uint8Array(parts[0] as Uint8Array)
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}
