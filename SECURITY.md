# Security Policy

See also: [the root SECURITY.md policy for all my
repositories](https://github.com/isaacs/.github/blob/main/SECURITY.md).

All the rules in that policy apply to this project as well.

## Report a vulnerability

Use the [private report
form](https://github.com/isaacs/node-tar/security/advisories/new)
of GitHub. Do not open a public issue. Do not report through a
third-party bounty service.

**No third-party reporting or bounty services are authorized to
act on behalf of or as proxy to this project. Only _direct_
vulnerability reports via the private GitHub Security Advisory
reporting system will be accepted.**

## What is a vulnerability

The "Security" section of the [README](./README.md#security) says
what this package does to an archive from a source that is not
trusted, what the caller must do, and which races are out of
scope.

## Archives that tar programs read in different ways

Tar programs do not read each unusual header in the same way.
This package stops with an error when the size or the name of an
entry is not sure. The tests in `test/differential.test.ts`
compare this package with bsdtar, GNU tar, and Python `tarfile`.

A report of this type is a vulnerability if all of these are
true:

- This package reads or extracts an entry, with no error.
- bsdtar, GNU tar, or Python `tarfile` does not show that entry.
- That program reads the archive with no error and no warning,
  and with exit status 0.

Python `tarfile` stops with no error at a block that is not a valid
header, and it does not read the entries after that block. That is
not a read with no error. A read by Python counts only if it stops
at a null block or at the end of the file. This package, bsdtar,
and GNU tar skip such a block with a warning, and read the entries
after it. With `strict`, this package stops there with an error.

Give the archive, or a script that makes it, and the output of
the other program with its version.

**A vulnerability of this type has low severity.** It can do harm
only if a person or a tool checks the archive with one tar
program and extracts it with a different one. Few users do that,
so an attack depends on this specific behavior. And even then,
the impact is usually limited to a single extraneous file
extracted into the target folder. It **may** be considered higher
severity if the exploit can be shown to do additional damage,
such as writing outside the target folder, overwriting sensitive
system files, or other impacts that extend the blast radius.

It is a bug, not a vulnerability, if the other program gives an
error or a warning, or if this package stops with an error and
shows fewer entries.
