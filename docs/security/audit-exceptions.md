# Dependency-audit exceptions

`npm audit --audit-level=high` fails on every advisory at or above the level,
including advisories that have no patched release. Lowering the level, or
letting the job stay red, both hide the next real finding. Instead the portal
audit runs through `scripts/audit-gate.mjs`, which keeps the level and fails on
any advisory that is not named in a reviewed exception list.

- List: `security/audit-exceptions.portal.json`
- Gate: `node scripts/audit-gate.mjs --prefix portal --level high --allowlist security/audit-exceptions.portal.json`

The gate fails when an advisory at or above the level is missing from the list,
and it fails outright once the list's `review_by` date has passed, so an
exception cannot quietly outlive its review. It prints a note for entries that
are no longer reported, so they get removed.

## Current exception: the Docusaurus build toolchain

The listed advisories are all in packages that run only while the docs portal is
generated: `domutils` (through cheerio and css-select) and
`html-minifier-terser`. The build emits static HTML/CSS/JS; none of these
packages ship to a reader, and they process repository content the maintainers
control.

There is no fixed release to move to. `html-minifier-terser` 8.0.0 is both the
latest published version and inside the vulnerable range. The `domutils`,
`css-select`, `css-what` and `htmlparser2` fixes exist only in majors that
Docusaurus's cheerio cannot take: forcing them with npm overrides produced 9
high and 17 critical findings, worse than leaving them. Docusaurus is already on
its latest release (3.10.2) and the advisory range covers all of 3.8.0-3.10.2.

Remove an entry as soon as a Docusaurus or `@easyops-cn/docusaurus-search-local`
release clears it, and re-review the whole list by the date in the file.
