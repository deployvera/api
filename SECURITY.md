# Security policy

This API manages hosting accounts, billing and customer deployments, so security reports are taken seriously.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this
repository (Security tab, "Report a vulnerability").

Include what you found, how to reproduce it and what you think the impact is. We aim to
acknowledge a report within three working days.

## Scope notes

- Abuse-detection rules are not included in this repository. The stubs allow every workload, so an
  installation that accepts strangers must supply its own.
- The application connects to PostgreSQL as a restricted role and relies on row-level security. Never run
  it with the owner role or a superuser.
- Secrets (encryption key, session and OTP secrets, provider tokens) come from the environment. Generate your own.
- Admin routes (with the api-admin overlay) should be reachable only over a private network.
