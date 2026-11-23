# deployvera-mcp






```sh
claude mcp add --transport http deployvera https://mcp.deployvera.com/mcp
```










```json
{
  }
}
```


```json
{
  "inputs": [
    { "type": "promptString", "id": "deployvera-token", "description": "DeployVera token (dvp_...)", "password": true }
  ],
  "servers": {
    "deployvera": {
      "type": "http",
      "url": "https://mcp.deployvera.com/mcp",
      "headers": { "Authorization": "Bearer ${input:deployvera-token}" }
    }
  }
}
```

### Local (stdio via npx)


```sh
```


```json
{
  "mcpServers": {
    "deployvera": {
      "command": "npx",
      "args": ["-y", "deployvera-mcp"],
      "env": { "DEPLOYVERA_TOKEN": "dvp_..." }
    }
  }
}
```



| Tool | Scope | What it does |
|------|-------|--------------|
| `list_services` | read | Your own services with plan, status, app quota, apps used and free slots. Shared services are not included |
| `list_repositories` | read | Repositories you can deploy from connected GitHub/GitLab (and Gitea where enabled): provider, full name, URL, default branch, private flag. No tokens |
| `list_projects` | read | Projects with status, live URL, repo/branch, last build |
| `get_project` | read | Details, latest build, and whether the live commit is behind the branch |
| `check_domain` | read | Whether a custom domain is attached and whether each name currently points to the project (live DNS lookup) |
| `get_build` | read | Build status (latest by default); `wait_seconds` (0-120) polls every 5 s until it ends |
| `list_databases` | read | Managed databases (id, name, engine, status, project). Never connection details or credentials |
| `get_database_logs` | read | Tail (default 100, max 500) of a managed database's sanitized operational log |
| `get_build_logs` | read | Tail (default 200, max 1000) of the sanitized build log, or `source: "runtime"` |
| `explain_build_failure` | read | Reason code, plain-English cause, concrete fix steps and the last ~40 log lines |
| `list_env_vars` | env | Keys and flags only (build-time, multiline). Values are never returned |
| `set_env_vars` | env | Bulk set `{KEY: value}`; optional `build_time`, `apply` (restart), `approval_id`. Overwriting an existing variable needs approval. Values are never echoed |
| `delete_env_var` | env | Delete by key; always needs approval, optional `approval_id` |
| `deploy` | deploy | Deploy the branch head, or a specific `commit_sha`; returns the build id; optional `approval_id` |
| `rollback` | deploy | Redeploy the retained image of the previous successful build (default) or of a chosen earlier build via `build_id`, without a rebuild; always needs approval, optional `approval_id` |
| `cancel_build` | deploy | Cancel a queued or running build |
| `create_project` | deploy | Create a project in one of your own services from a Git repository (`service_id`, `repo_url`, `source`, `branch`; optional `name`, `port`, `build_method`, `root_directory`); always needs approval. No env values: use `set_env_vars` afterwards |
| `start_domain_verification` | deploy | Returns the DNS records (TXT ownership challenge plus CNAME/A) the user must create for a custom domain; changes no routing, no approval |
| `set_domain` | deploy | Attaches the domain once DNS is verified (otherwise an error to retry after propagation); always needs approval |
| `remove_domain` | deploy | Detaches the custom domain; always needs approval |
| `check_approval` | read | Status of an approval request (pending, approved, denied, expired, used) |
| `report_to_deployvera` | support | Send a detailed issue or product suggestion to support, optionally linked to a project and related URLs |

New project and domain: `list_services` (a service with a free slot; ordering a plan stays in the panel) -> `list_repositories` -> `create_project` (approval) -> `set_env_vars` -> `deploy` / `get_build` -> `start_domain_verification` -> create the DNS records -> `set_domain` (approval) -> `check_domain`.

Typical flow after pushing code: `deploy`, then `get_build` with `wait_seconds=120`. If it fails: `explain_build_failure`, fix, push, repeat.

## Approvals

Risky actions need a human in the loop, whichever token type is used: `rollback`, `delete_env_var`, `create_project`, `set_domain`, `remove_domain` and `set_env_vars` when it overwrites an existing variable always, and `deploy` (plus `set_env_vars` with only new variables, and its `apply` restart) when the token or grant has "Her dağıtımda onay iste" enabled.

1. The tool returns a normal result (not an error) with an approval link, its expiry (10 minutes) and an `approval_id`.
2. The agent shows the link to you. Approval links open on `https://deployvera.com/approve/…`. Check that the address bar shows `deployvera.com` before you enter your password, then confirm (or deny) with your password and TOTP.
3. The agent calls the same tool again with the same arguments plus `approval_id`; the server sends it as `X-DeployVera-Approval`. `check_approval` shows the status meanwhile.

An approval is single-use and bound to your token, the action and its arguments. The agent cannot approve on your behalf. Denied, expired, pending and mismatching approvals return clear messages. The hosted MCP transport is stateless; the agent learns the decision through `check_approval` and retries the approved action, rather than through a server-push webhook.

The server is stateless (JSON responses, no sessions), so it cannot ask the client to open the link itself through MCP URL elicitation; the link is returned in the tool result instead.

## Security notes

- Stdio: the token lives only in the `DEPLOYVERA_TOKEN` environment variable of the MCP process. Remote: it lives only in memory for the duration of one request and is never stored or logged (only its first 12 characters appear in the access log). It is sent only in the `Authorization` header to the configured API and is never logged or returned in tool output.
- Use the smallest scope set that works; a read-only token cannot change anything.
- Environment variable values are write-only from the model's point of view: they are masked in `list_env_vars`, never echoed by `set_env_vars` and scrubbed from error text. Note that a value you give to the agent in a prompt is, of course, visible to that agent.
- The API enforces ownership, plan limits, rate limits and a route allowlist on token requests; the server cannot reach admin, billing or account routes.
- Redirects are not followed and requests time out after 30 s.

## Development

```sh
cd mcp
npm install
npm test
```

The package is self-contained and does not import from the API sources.

## License

MIT
