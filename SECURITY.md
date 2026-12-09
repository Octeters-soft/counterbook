# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository ("Security" tab → "Report a vulnerability").

We aim to acknowledge reports within 3 working days and to agree a disclosure timeline with you.

## Scope

Counter Book handles financial and personal data. We especially want to hear about:

- tenant isolation failures (one organization reading or changing another's data);
- permission bypasses (RBAC or scope checks);
- ways to post unbalanced, mutated or back-dated ledger entries outside the rules;
- leaks of personal data that should be redactable.

## Supported versions

Before 1.0, only the latest minor release receives security fixes.
