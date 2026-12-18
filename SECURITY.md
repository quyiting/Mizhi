# Security

Mizhi operates a local, visible Chrome window and stores its configuration and
state on disk. `config.json`, `data/`, and browser profiles are ignored by git;
never commit BOSS tokens, cookies, phone numbers, or resume files.

## Reporting

Please report security issues privately through the repository's
[Security Advisories](https://github.com/quyiting/Mizhi/security/advisories/new)
rather than opening a public issue.

## Usage risk

Automation can violate a platform's terms or trigger account restrictions.
Mizhi intentionally keeps the minimum delay at 30 seconds, stops on risk
signals, and never tries to bypass verification or platform limits. You remain
responsible for how you use it.

## Scope

This is a personal, local-first tool. It does not provide hosted accounts,
multi-user sessions, or any guarantee that a job board will allow automation.
