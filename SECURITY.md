# Security Policy

## Reporting a vulnerability

Please do not report security problems in public issues, discussions or pull
requests.

Report them privately in one of these ways:

1. **GitHub private vulnerability reporting.** Open the repository's
   **Security** tab and choose **Report a vulnerability**. Only the
   maintainers can see the report.
2. **Email:** `security@getarth.ai`.

Please include:

- what is affected (repository, version or commit, operating system);
- the steps to reproduce, or a proof of concept;
- the impact you expect (for example: code execution, data leaving the
  machine, a secret written to disk or to a log);
- whether you want to be credited, and under what name.

## What happens next

| Step | Target |
|---|---|
| We confirm we received the report | within 3 business days |
| We give a first assessment and a fix plan | within 10 business days |
| We ship a fix or a mitigation | within 90 days of the report |

We keep you informed while we work on it, agree a disclosure date with you,
and credit you in the release notes and the security advisory unless you ask
us not to.

## Supported versions

Only the latest release receives security fixes. Please upgrade before you
report, and tell us if the problem is also present in the latest release.

## Scope

These tools run on your own machine. They install hooks that run shell
commands, start local services and can call model providers with your own
keys. Reports we especially want:

- a hook, script or installer that runs something you did not ask for;
- a local service reachable from another machine by default;
- data leaving the machine when the documentation says it does not;
- a secret written to a log, a trace, a file in the repository or a
  telemetry export.

Out of scope: problems in third-party services or models themselves, and
problems that need an attacker who already controls your user account.
