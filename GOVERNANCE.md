# Governance

## Roles

**Users** use the project and report problems.

**Contributors** open issues and pull requests. Anyone can be a contributor.

**Maintainers** review and accept changes, port accepted pull requests into the
source repository (see [CONTRIBUTING.md](CONTRIBUTING.md)), cut releases and
handle security reports.

## Maintainers

| GitHub | Area |
|---|---|
| `pganapathy80` | all areas (project owner) |
| `mudy` | all areas |
| `attaluri1210` | all areas |

## How decisions are made

- A pull request merges with the approval of 1 maintainer.
- Day-to-day changes are decided by the maintainer reviewing the pull request.
- A change that alters a public interface, the licence, the data that leaves a
  user's machine or the security model needs approval from
  1 maintainer and is discussed in a public issue first.
- If maintainers disagree, the project owner (`pganapathy80`) decides.

## Response targets

| What | Target |
|---|---|
| First response to a new issue | within 5 business days |
| First review of a pull request | within 5 business days |
| Security reports | see [SECURITY.md](SECURITY.md) |

These are targets, not guarantees.

## Becoming a maintainer

A maintainer nominates a contributor with a record of accepted contributions
in a public issue. The nomination is accepted with the approval of 1 other
maintainer; if maintainers disagree, the project owner decides.

## Commercial features

The project is open core. The open code in this repository is Apache-2.0.
Commercial features are developed separately in a private `ee/` directory,
are not published here, and do not accept outside contributions.
