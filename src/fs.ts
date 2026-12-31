// The file system functions that this package calls. `node:fs/promises`
// fits `TarFS`, and `node:fs` fits `TarFSSync`.

import type { OpenConstants } from './write-flag.js'

/** The subset of a `node:fs/promises` `FileHandle` that the code uses. */
export type TarFileHandle = {
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>
  stat(): Promise<{ size: number }>
  close(): Promise<void>
}

/** The subset of `node:fs/promises` that the code uses. */
export type TarFS = {
  open(path: string, flags: string): Promise<TarFileHandle>
}

/** The subset of `node:fs` that the sync code uses. */
export type TarFSSync = {
  openSync(path: string, flags: string): number
  fstatSync(fd: number): { size: number }
  readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number
  closeSync(fd: number): void
}

/** The subset of the `Stats` of `lstat` that the extraction uses. */
export type ExtractStats = {
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
  nlink: number
  mode: number
  mtime: Date
  /**
   * The device number and the inode number. If `lstat` gives no
   * `ino`, or the number 0, the extraction checks each parent
   * directory of each entry again, and an archive with deep paths
   * is slow.
   */
  dev?: number
  ino?: number
}

/** The subset of a `FileHandle` that the extraction uses. */
export type ExtractFileHandle = {
  /**
   * If the result has a `bytesWritten` number that is less than the
   * length of the data, the extraction writes the remaining data.
   */
  write(data: Uint8Array): Promise<unknown>
  /**
   * Write the parts in sequence at the current position. If the
   * handle has it, the extraction writes the parts of a file with
   * one call. The result is as for `write`, with the count of all
   * the parts.
   */
  writev?(data: Uint8Array[]): Promise<unknown>
  utimes(atime: Date, mtime: Date): Promise<void>
  chown(uid: number, gid: number): Promise<void>
  close(): Promise<void>
}

/**
 * The subset of `node:fs/promises` that the extraction uses. To read
 * the archive from a file, it also uses `TarFS`.
 */
export type ExtractFS = {
  /** Without it, the flag of `open` is `'w'`. */
  constants?: OpenConstants
  open(
    path: string,
    flags: string | number,
    mode: number,
  ): Promise<ExtractFileHandle>
  stat(path: string): Promise<{ isDirectory(): boolean }>
  lstat(path: string): Promise<ExtractStats>
  mkdir(
    path: string,
    options: { mode: number; recursive?: boolean },
  ): Promise<string | undefined>
  chmod(path: string, mode: number): Promise<void>
  chown(path: string, uid: number, gid: number): Promise<void>
  lchown(path: string, uid: number, gid: number): Promise<void>
  utimes(path: string, atime: Date, mtime: Date): Promise<void>
  lutimes(path: string, atime: Date, mtime: Date): Promise<void>
  rmdir(path: string): Promise<void>
  unlink(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  link(target: string, path: string): Promise<void>
  symlink(target: string, path: string): Promise<void>
}

/**
 * The subset of `node:fs` that the sync extraction uses. To read the
 * archive from a file, it also uses `TarFSSync`.
 */
export type ExtractFSSync = {
  /** Without it, the flag of `openSync` is `'w'`. */
  constants?: OpenConstants
  openSync(path: string, flags: string | number, mode: number): number
  /**
   * Returns the number of bytes written. If it is less than the
   * length of the data, the extraction writes the remaining data.
   */
  writeSync(fd: number, data: Uint8Array): number
  futimesSync(fd: number, atime: Date, mtime: Date): void
  fchownSync(fd: number, uid: number, gid: number): void
  closeSync(fd: number): void
  statSync(path: string): { isDirectory(): boolean }
  lstatSync(path: string): ExtractStats
  mkdirSync(
    path: string,
    options: { mode: number; recursive?: boolean },
  ): string | undefined
  chmodSync(path: string, mode: number): void
  chownSync(path: string, uid: number, gid: number): void
  lchownSync(path: string, uid: number, gid: number): void
  utimesSync(path: string, atime: Date, mtime: Date): void
  lutimesSync(path: string, atime: Date, mtime: Date): void
  rmdirSync(path: string): void
  unlinkSync(path: string): void
  renameSync(from: string, to: string): void
  linkSync(target: string, path: string): void
  symlinkSync(target: string, path: string): void
}

/**
 * The device number and the inode number of a file. With the option
 * `bigint: true`, `node:fs` gives them as `bigint` values, which are
 * exact. A `number` larger than `Number.MAX_SAFE_INTEGER` is not
 * exact: two files can have the same value.
 */
export type FileId = { dev: number | bigint; ino: number | bigint }

/** The option that asks for the exact `FileId` of a file. */
export type BigIntOption = { bigint: true }

/** The subset of the `Stats` of `lstat` that the creation uses. */
export type CreateStats = {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  dev: number
  ino: number
  nlink: number
  mode: number
  uid: number
  gid: number
  size: number
  mtime: Date
  atime: Date
  ctime: Date
}

/**
 * The subset of the `Stats` that `lstat` gives with the option
 * `bigint: true`.
 */
export type CreateBigIntStats = {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  dev: bigint
  ino: bigint
  nlink: bigint
  mode: bigint
  uid: bigint
  gid: bigint
  size: bigint
  mtime: Date
  atime: Date
  ctime: Date
}

/** The subset of a `FileHandle` that the creation uses. */
export type CreateFileHandle = {
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>
  stat(): Promise<{ size: number; dev: number; ino: number }>
  stat(options?: BigIntOption): Promise<FileId>
  close(): Promise<void>
}

/**
 * The subset of `node:fs/promises` that the creation uses. It also
 * fits `TarFS`, which reads an `@archive` operand.
 *
 * With the `bigint` option of the creation, each call of `lstat`,
 * `stat`, and `stat` of the handle has the option `bigint: true`.
 * `lstat` and `stat` then give all the fields of
 * `CreateBigIntStats`.
 *
 * Without it, the creation calls `lstat` (`stat` with `follow`) a
 * second time, with the option `bigint: true`, only when the `dev`
 * or `ino` number is not a safe integer, and only for a file with
 * more than one link, or with `follow` for a directory. For a file
 * that it reads, with such a number and without `follow`, it calls
 * `stat` of the handle and `lstat` with the option after the `open`.
 *
 * A function can ignore the option and return numbers.
 */
export type CreateFS = {
  open(
    path: string,
    flags: string,
    mode?: number,
  ): Promise<CreateFileHandle>
  lstat(path: string): Promise<CreateStats>
  lstat(
    path: string,
    options?: BigIntOption,
  ): Promise<CreateStats | CreateBigIntStats>
  stat(path: string): Promise<CreateStats>
  stat(
    path: string,
    options?: BigIntOption,
  ): Promise<CreateStats | CreateBigIntStats>
  readdir(path: string): Promise<string[]>
  readlink(path: string): Promise<string>
}

/**
 * The subset of `node:fs` that the sync creation uses. It also fits
 * `TarFSSync`, which reads an `@archive` operand. The `bigint` option
 * is used as in `CreateFS`.
 */
export type CreateFSSync = {
  openSync(path: string, flags: string, mode?: number): number
  fstatSync(fd: number): { size: number; dev: number; ino: number }
  fstatSync(fd: number, options?: BigIntOption): FileId
  readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number
  writeSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number
  closeSync(fd: number): void
  lstatSync(path: string): CreateStats
  lstatSync(
    path: string,
    options?: BigIntOption,
  ): CreateStats | CreateBigIntStats
  statSync(path: string): CreateStats
  statSync(
    path: string,
    options?: BigIntOption,
  ): CreateStats | CreateBigIntStats
  readdirSync(path: string): string[]
  readlinkSync(path: string): string
}

/**
 * The subset of `node:fs/promises` that `replace` and `update` use:
 * `open` with the flags `'r+'`, `'w+'`, and `'r'`, the functions of a
 * file handle, and the functions that read the files to add.
 */
export type ReplaceFS = CreateFS

/** The subset of `node:fs` that `replaceSync` and `updateSync` use. */
export type ReplaceFSSync = CreateFSSync

/**
 * The subset of `node:fs/promises` that `delete` uses: the functions
 * that read and write an archive file, `stat`, `rename`, `unlink`,
 * and `chmod`.
 *
 * `chmod` is optional. Without it, the permission bits of the new
 * file can differ from the bits of the archive: `open` removes the
 * bits of the process umask, and an archive with no bits gets the
 * default mode.
 */
export type DeleteFS = TarFS &
  CreateFS &
  Pick<ExtractFS, 'rename' | 'unlink'> &
  Partial<Pick<ExtractFS, 'chmod'>>

/**
 * The subset of `node:fs` that `deleteSync` uses. `chmodSync` is
 * optional, as `chmod` is in `DeleteFS`.
 */
export type DeleteFSSync = TarFSSync &
  CreateFSSync &
  Pick<ExtractFSSync, 'renameSync' | 'unlinkSync'> &
  Partial<Pick<ExtractFSSync, 'chmodSync'>>
