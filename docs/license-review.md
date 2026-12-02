# Dependency and licence review

Reviewed for v0.1.0 on 2026-12-02. agent-claim-check is MIT-licensed. Versions are locked in
`package-lock.json`, and CI installs them with `npm ci --ignore-scripts`.

## Runtime

None. The published package contains only the compiled JavaScript in `dist/`, the JSON Schemas,
`LICENSE`, `README.md` and `CHANGELOG.md`, and it uses only Node.js built-in modules. The XML
parser is written for this project rather than taken from a library, so there is nothing to
attribute. Users therefore receive no third-party code and no licence obligations beyond MIT.

## Development only (not distributed)

| Package | Version | Licence | Used for |
|---|---|---|---|
| typescript (with its `@typescript/typescript-<platform>` native compiler packages) | 7.0.2 | Apache-2.0 | Compiling and type-checking |
| @types/node | 22.20.7 | MIT | Node.js type definitions |
| undici-types | 6.21.0 | MIT | Dependency of @types/node |
| ajv | 8.20.0 | MIT | Tests: validating examples and reports against the JSON Schemas |
| fast-deep-equal | 3.1.3 | MIT | Dependency of ajv |
| fast-uri | 3.1.9 | BSD-3-Clause | Dependency of ajv |
| json-schema-traverse | 1.0.0 | MIT | Dependency of ajv |
| require-from-string | 2.0.2 | MIT | Dependency of ajv |

Apache-2.0, MIT and BSD-3-Clause are permissive and compatible with releasing this project under
MIT. None of these packages is bundled into the published package or release tarball, so their
attribution requirements do not apply to users of agent-claim-check.

## Runtime tools

`git` is invoked as a separate program when Git-based criteria are evaluated. It is not
distributed with agent-claim-check; running it as an external program creates no licence
obligation (Git is GPL-2.0).

## CI

GitHub Actions `actions/checkout` and `actions/setup-node` (MIT) are pinned to full commit SHAs in
`.github/workflows/ci.yml`.

## Demo and fixtures

The demo project in `examples/` and the JUnit fixtures in `test/fixtures/` were written for this
repository and are covered by its MIT licence. They are synthetic and contain no real tokens,
hosts or personal data; the "secret" values in `test/fixtures/junit/surefire.xml` exist to prove
they are not copied into reports.
