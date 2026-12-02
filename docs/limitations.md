# What agent-claim-check can and cannot verify

agent-claim-check reports what it can observe. It does not judge whether code is correct, and a
`verified` status should be read as "the evidence asked for is there", never as "the task is done
well". Treat the report as input to a review, not as a replacement for one.

## Evidence, not correctness

- **File existence** shows that a file is present. An empty file or a stub passes `file-exists`.
- **File changes** show that something at a path differs from the base. A one-character change, a
  comment or a broken edit passes `file-changed`. Pair it with tests and review.
- **Unchanged files** are compared with the base commit only. A file changed and changed back is
  unchanged.
- **Test results** come from JUnit XML files that already exist. agent-claim-check never runs
  tests, so it cannot know how a report was produced. A report written by the agent under review,
  copied from another branch or edited by hand looks the same as a real one. Produce the reports
  yourself, in the same CI job, from the code being checked.
- **Test names** are matched exactly. A test with the expected name can test something else, or
  nothing; a passing test is only as meaningful as its assertions.
- **Stale reports** are detected only when the report is committed to Git and unchanged since the
  base. An untracked or ignored report from an earlier run is not detected; delete old reports
  before running the tests.
- **Skipped tests** never count as passed.

## Git comparison

- Changes are measured between the base commit and the **working tree**, including uncommitted and
  untracked files (ignored files are not included). Uncommitted work therefore counts; commit or
  stash it first if that is not what you want.
- The tool does not refresh the Git index, because that would run filters configured in the
  repository. When a tracked file's timestamps changed, its content is hashed and compared with the
  base instead. Files whose content is rewritten by clean filters (for example Git LFS pointers)
  can therefore be reported as modified when Git would say they are not. Line-ending conversion
  (`core.autocrlf`) is handled.
- Renames are reported as a deletion plus an addition. Submodules are reported as changed when
  their recorded commit differs or their work tree has changes; files inside them are not listed.
- With a shallow clone the base commit may be missing; Git criteria are then `unverified`.
- Git configuration outside the repository still applies to what counts as ignored
  (`core.excludesFile`).

## Scope

- Only the check types listed in [claims-format.md](claims-format.md) exist. There is no
  content search, coverage, lint or build check, and no way to run a command, by design.
- Reports are limited to 32 MiB each and 50 per criterion; larger inputs are `unverified`.
- Non-UTF-8 file names are reported with replacement characters.
- Letter case and Unicode normalization are handled as described in the format document, but a
  file system that silently rewrites names in other ways can still cause a mismatch.
