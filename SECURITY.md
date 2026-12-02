# Security

agent-claim-check is designed to be run on working trees you do not trust, such as a coding
agent's output. Its boundaries:

- **No execution from inputs.** The claims file has no check type that runs a command; unknown
  types and properties are rejected. Tests are never run.
- **Git without side effects.** Only fixed plumbing commands are run (`rev-parse`, `merge-base`,
  `diff-index`, `ls-files`) with an argument array and no shell. The `git` executable is taken
  from an absolute `PATH` directory outside the project, so a `git` binary planted in the project
  is never run. `GIT_*` variables from the environment are dropped, optional locks are off (the
  index is never written), the file-system monitor is disabled on the command line, and plumbing
  diffs do not refresh the index, so clean/smudge filters, external diff drivers, textconv and
  hooks configured in the repository are not started. A test configures all of these to run a
  command and asserts that it never ran.
- **XML without entities.** The built-in JUnit parser rejects any document type declaration, so
  external entities, external DTDs and entity expansion cannot occur. Only the five predefined
  entities are recognised. Files are limited to 32 MiB, 256 nesting levels and 2,000,000 elements.
- **Paths stay inside the project.** Claims paths are validated lexically (no absolute paths,
  `..`, backslashes, device names) and resolved segment by segment; symbolic links are followed only
  when their target is inside the project root.
- **No secret leakage.** Failure messages, stack traces and captured output in test reports are
  never stored or printed. Reports contain project-relative paths only, never the absolute project
  location. Error messages carry error codes, not file contents.
- **Terminal safety.** Control characters, C1 controls and bidirectional overrides from input
  files are printed as visible escapes.
- **Local only.** No network access, no telemetry and no writes except the report on standard
  output.

## Reporting a vulnerability

Please report security issues privately through
[GitHub Security Advisories](https://github.com/jahau/agent-claim-check/security/advisories/new)
rather than in a public issue.
