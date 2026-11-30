# Contributing

Thank you for helping. This page explains how a change gets from your pull
request into a release.

## How this repository works

This public repository is an **export**. It is generated from a private source
repository on every release and pushed here as one commit. Nobody develops in
it directly, and its history is not the project's full history.

Your pull request is still the way in:

1. You open a pull request here, as on any project.
2. A maintainer reviews it here, in public, and may ask for changes.
3. Once it is accepted, a maintainer **ports it into the private source
   repository as a commit that keeps you as the author** and keeps your
   `Signed-off-by` line.
4. The pull request here is closed with a link to the release that contains
   it. Your change appears in this repository with the next export.

Because of step 3, a pull request is closed rather than merged. That is
expected. Your authorship is kept and the change is listed in
[CHANGELOG.md](CHANGELOG.md) with credit.

## Sign your commits (DCO)

Every commit must carry a Developer Certificate of Origin sign-off. By adding
it you certify the statements in the [DCO 1.1](https://developercertificate.org/):
in short, that you wrote the change or otherwise have the right to submit it
under this project's licence.

Add the line with `-s`:

```bash
git commit -s -m "fix: describe the change"
```

which appends:

```
Signed-off-by: Your Name <you@example.com>
```

Use your real name and an address you can be reached at. The
[DCO GitHub App](https://github.com/apps/dco) checks every pull request and
fails it while any commit lacks a sign-off; pull requests with unsigned commits
cannot be accepted. To sign commits you already made:
`git rebase --signoff <base-branch>`.

## Licence of contributions

The code in this repository is licensed under the
[Apache License 2.0](LICENSE). Contributions are accepted under the same
licence (Apache-2.0, section 5).

Commercial features live in a separate `ee/` directory of the private source
repository. That directory is not part of this export and
**does not accept outside contributions**. If your change would need to touch
it, open an issue first and describe the problem instead.

## Core or ee/: where does my code go

- **Import direction.** Core never imports `ee/`. `ee/` may import core. The
  core build and its tests must pass with `ee/` deleted.
- **Registration seams.** Core exposes registration points. Code in `ee/`
  registers itself into them at start-up, and core never names an `ee/` module.
  If your change needs new behaviour from `ee/`, add the seam in core and
  leave the `ee/` side to the maintainers.
- **Open.** Ships in the public open edition. Use it for anything that stands
  alone and has no paid-only dependency.
- **Pro.** Ships only in the paid add-on bundle. Use it for an item that
  references a pro-only item, or that is paid-only by design.
- **Internal.** Stays in the source repository and is never compiled into any
  plugin. Use it for maintainer tooling.
- **`ee/` accepts no external contributions.** Open an issue instead and
  describe the problem.

## Before you open a pull request

- For anything larger than a small fix, open an issue first so we can agree
  on the approach.
- Keep the change focused: one problem per pull request.
- Add or update tests. Run the repository's test command (see the README)
  and include the result in the pull request description.
- Do not include secrets, API keys, personal paths or machine names in code,
  tests, fixtures or logs.

## Licence headers (SPDX)

New source files start with an SPDX header in the file's comment syntax:

```
# SPDX-FileCopyrightText: <year> <copyright holder>
# SPDX-License-Identifier: Apache-2.0
```

Files that cannot carry a comment (JSON, images, generated files) are covered
by [REUSE.toml](REUSE.toml) instead. Code copied or adapted from another
project keeps its original copyright and licence; say where it came from in
the pull request so it can be added to [NOTICE](NOTICE). The project follows
the [REUSE](https://reuse.software/) specification; `reuse lint` checks it.

## Code of conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security problems

Do not open a public issue. Follow [SECURITY.md](SECURITY.md).
