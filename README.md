# DeployVera API

The HTTP API behind DeployVera: accounts, sessions and MFA, plans and billing, Git-based deployments,
managed databases, custom domains, support tickets and agent (MCP) access.

This is source-available software under [FSL-1.1-ALv2](LICENSE) (each version converts to Apache-2.0
after two years). `mcp/` is MIT.

## Related repositories

| Repository | What it is |
| --- | --- |
| [deployvera/api](https://github.com/deployvera/api) | this API, without admin routes |
| [deployvera/api-admin](https://github.com/deployvera/api-admin) | overlay with the admin HTTP routes |
| [deployvera/web](https://github.com/deployvera/web) | customer panel |
| [deployvera/web-admin](https://github.com/deployvera/web-admin) | admin screens |
| [deployvera/engine](https://github.com/deployvera/engine) | the deployment engine |

## What is not included

Abuse-detection rules, thresholds, signatures and the disposable e-mail list are not part of this
repository. The files that held them are stubs that detect nothing and allow everything. Do not open an
installation to strangers without your own checks. The legal texts in `src/lib/legal-policies.json` are
placeholders.

## Run

Requirements: Node.js 24, PostgreSQL 16 or newer (with `psql`), Redis. Deployments also need a Coolify
instance or DeployVera Engine.

```sh
npm ci
cp .env.example .env    # fill in your own values
npm run db:migrate:remote
npm start               # port 8000, routes under /api
```

`npm test` runs the smoke tests; they need no database, but a few expect a local Redis. The
`npm run test:<group>` scripts also need a disposable local PostgreSQL. Never point tests at real data.

Admin routes are loaded only if `src/admin/routes.js` exists, which comes from the `api-admin` overlay.

Code comments are mostly in Turkish.
