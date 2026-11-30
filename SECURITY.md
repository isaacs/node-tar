# Security Policy

See also: [the root SECURITY.md policy for all my
repositories](https://github.com/isaacs/.github/blob/main/SECURITY.md).

All the rules in that policy apply to this project as well.

## Report a vulnerability

Use the [private report
form](https://github.com/isaacs/node-tar/security/advisories/new)
of GitHub. Do not open a public issue.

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

Give the archive, or a script that makes it, and the output of
the other program with its version.

It is a bug, not a vulnerability, if the other program gives an
error or a warning, or if this package stops with an error and
shows fewer entries.
