# Claims file format (schema 1.0)

A claims file is a UTF-8 JSON document (a byte order mark is accepted) of at most 1 MiB. The JSON
Schema is [schemas/claims-1.0.schema.json](../schemas/claims-1.0.schema.json); agent-claim-check
validates more strictly than the schema in two places, noted below. Every problem in a file is
reported at once, with its location (for example `criteria[2].check.path`), and the exit code is 2.

## Top level

| Property | Required | Description |
|---|---|---|
| `schemaVersion` | yes | Must be `"1.0"`. Other versions are rejected with a clear message rather than read partially. |
| `criteria` | yes | 1 to 500 criteria, evaluated and reported in this order. |
| `task` | no | One line describing the task (at most 500 characters); shown in reports. |
| `git` | no | `base`: commit, branch or tag to compare with (default `HEAD`). `mergeBase`: `true` to compare with the merge base of `HEAD` and `base`. Both can be overridden with `--base` and `--merge-base`. |
| `$schema` | no | Ignored; lets editors find the schema. |

Unknown properties are errors everywhere, so a typo such as `"chek"` cannot silently disable a
criterion.

## Criteria

| Property | Description |
|---|---|
| `id` | 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or digit; unique in the file. |
| `description` | What the criterion means, in words (at most 500 characters). |
| `check` | One of the check objects below. |

## Paths

Paths in checks are relative to the project root (`--root`, default the current directory):

- forward slashes only, no leading `/`, no drive letter, no empty, `.` or `..` segments;
- no control characters and none of `< > : " | ? * \`;
- no segment ending in a dot or a space, and no reserved Windows device names such as `CON`, `NUL`
  or `COM1.txt` (checked by agent-claim-check, not by the JSON Schema);
- at most 1024 characters;
- a trailing `/` names a directory (allowed for `file-exists`, `file-changed` and
  `file-unchanged`, not for report files).

Letter case must match exactly, on every file system: `src/Client.ts` does not match
`src/client.ts`, and the report says so. Names in different Unicode normalization forms match.
A symbolic link is followed only when its target is inside the project root; otherwise the
criterion is `unverified` and the target is not read.

## Checks

### `file-exists`

```json
{ "type": "file-exists", "path": "src/rate-limiter.js" }
```

Verified when the path is a regular file (or, with a trailing `/`, a directory). Missing when it
does not exist or is the wrong kind. Unverified when it could not be inspected or leads outside the
root.

### `file-changed`

```json
{ "type": "file-changed", "path": "src/client.js", "change": "modified" }
```

Verified when the file, or with a trailing `/` any file under the directory, differs between the
base commit and the working tree. `change` narrows the kind: `any` (default), `added`, `modified`
or `deleted`. Renames count as a deletion and an addition. A file whose timestamps changed but
whose content did not is not a change. Unverified when Git could not be inspected.

### `file-unchanged`

```json
{ "type": "file-unchanged", "path": "test/" }
```

Verified when nothing at the path changed. Useful to show that an agent did not make tests pass by
editing them. Missing lists the changes found.

### `junit-testcase`

```json
{ "type": "junit-testcase", "reports": ["reports/junit.xml"], "classname": "RateLimiter", "name": "rejects the 11th request within a second" }
```

`name` and `classname` are compared exactly with the `name` and `classname` attributes of
`<testcase>`. All listed reports are read (at most 50, each at most 32 MiB).

| Outcome | Status |
|---|---|
| A matching test case failed or errored, in any report | missing |
| A report is malformed, unreadable or reaches outside the root | unverified |
| A report is committed to Git and unchanged since the base (stale) | unverified |
| No matching test case, or a listed report does not exist | missing |
| Every match was skipped | unverified |
| At least one match passed and none failed | verified |

A test that failed and then passed on a rerun (Surefire `flakyFailure`/`rerunFailure`) counts as
passed and is labelled flaky in the evidence.

### `junit-report`

```json
{ "type": "junit-report", "reports": ["reports/junit.xml"], "minTests": 4 }
```

Missing when any test case failed or errored, when a `<testsuite>` declares failures or errors in
its attributes that it does not list, when a report does not exist, or when fewer than `minTests`
(default 1) test cases passed. Skipped test cases do not count towards `minTests`. Unverified when
a report is malformed or stale, or when test cases have no name.

### `manual`

```json
{ "type": "manual" }
```

Always unverified. Use it for criteria that need human judgement, so they stay visible in the
report instead of being forgotten.

## JUnit XML support

Reports must be UTF-8 with `<testsuites>` or `<testsuite>` as the root; suites may be nested. This
covers Maven Surefire and Failsafe, Gradle, pytest, jest-junit, Node.js `--test-reporter=junit`,
gotestsum and most CI tools. Document type declarations are rejected (no external entities), only
the five predefined entities are recognised, and nesting is limited to 256 levels. Only element
names and the `name`, `classname`, `failures` and `errors` attributes are used; failure messages,
stack traces and captured output are ignored.

## Compatibility

The claims format and the JSON report each carry their own schema version. Within a major version,
new optional properties and check types may be added in a new minor version; this release reads
`1.0` only. Text output is for people and may change between releases; use `--format json` for
tools.
