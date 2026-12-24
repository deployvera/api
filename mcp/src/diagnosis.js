/**
 * Plain-English explanation for every reason code returned by the API's
 * build failure diagnosis (`failureDiagnosis.code`). Keep in sync with
 * src/lib/build-failure-diagnosis.js in the API; the test suite checks it.
 */
export const FAILURE_REASONS = {
  database_credentials: {
    cause: "The app (or its build step) was rejected by a database or Redis because the credentials are wrong or missing.",
    fix: [
      "Check the DATABASE_URL / REDIS_URL / DB_PASSWORD style variables with list_env_vars (keys only).",
      "Set the correct value with set_env_vars; make sure the password is a non-empty string and is not URL-mangled (special characters must be percent-encoded in connection URLs).",
      "Redeploy with deploy and follow it with get_build.",
    ],
  },
  dns: {
    cause: "A hostname could not be resolved during the build or startup (DNS lookup failed).",
    fix: [
      "Find the hostname in the log tail (getaddrinfo / ENOTFOUND / EAI_AGAIN line) and check it for typos.",
      "If it is an internal database host, use the internal endpoint shown in the DeployVera panel rather than a public name.",
      "EAI_AGAIN is often transient: retry with deploy once before changing anything.",
    ],
  },
  database_unreachable: {
    cause: "The app could not open a network connection to the database or another service (connection refused / timed out).",
    fix: [
      "Verify the host and port in the connection variable (list_env_vars) and that the database is running in the DeployVera panel.",
      "Make sure database access is not attempted at build time unless the variable is a build variable; avoid running migrations or DB calls inside the build step.",
      "Fix the variable with set_env_vars and redeploy.",
    ],
  },
  database_schema: {
    cause: "The database is reachable but the expected tables or columns do not exist (migrations have not run).",
    fix: [
      "Run the migrations (for example prisma migrate deploy, drizzle-kit migrate or the framework equivalent) against the production database before or as part of start.",
      "Add the migration command to the start script, e.g. \"start\": \"npm run migrate && node server.js\".",
      "Then deploy again.",
    ],
  },
  port: {
    cause: "The app tried to listen on a port that is already in use or not allowed.",
    fix: [
      "Listen on the port from the PORT environment variable (process.env.PORT) and on host 0.0.0.0 instead of a hard-coded port.",
      "Make sure the app is not started twice (for example by both a start script and a wrapper).",
    ],
  },
  disk: {
    cause: "The build ran out of disk space.",
    fix: [
      "Reduce the build output: add a .dockerignore (node_modules, .git, build artifacts), avoid committing large assets, clear caches in the build step.",
      "Retry with deploy; if it persists, upgrade the plan or contact DeployVera support.",
    ],
  },
  permissions: {
    cause: "A file or directory operation was denied (EACCES / EPERM / read-only filesystem).",
    fix: [
      "Do not write to the application directory at runtime; write to a mounted volume or /tmp instead.",
      "Check that scripts are executable (chmod +x in git) and that the Dockerfile USER can read the files it needs.",
    ],
  },
  source_transfer: {
    cause: "Fetching the source from Git failed mid-transfer (network interruption or very large repository).",
    fix: [
      "This is usually transient: call deploy again.",
      "If it repeats, shrink the repository (remove large files from history or use shallow-friendly content).",
    ],
  },
  native_dependency: {
    cause: "A native binary package (for example @rollup/rollup-*, @rolldown/binding-*, SWC) is missing for the build platform, usually because the lockfile was generated on another OS.",
    fix: [
      "Delete node_modules and the lockfile locally, run npm install again so optional platform packages are recorded, and commit the lockfile.",
      "Alternatively add the missing platform package (for example @rollup/rollup-linux-x64-gnu) to optionalDependencies.",
      "Push and run deploy.",
    ],
  },
  missing_start: {
    cause: "The platform could not find a start command: package.json has no \"start\" script.",
    fix: [
      "Add a \"start\" script to package.json, e.g. \"start\": \"node server.js\" (or \"next start\", \"node dist/index.js\").",
      "Alternatively set the start command in the project's build settings in the DeployVera panel.",
      "Push and run deploy.",
    ],
  },
  startup_error: {
    cause: "The build succeeded but the app crashed on start: the container logs show an uncaught error or stack trace (for example a missing environment variable or a failing database connection).",
    fix: [
      "Read the container logs in the build log (get_build_logs) and fix the error shown right after the app starts.",
      "Check that every required environment variable is set (list_env_vars) and that database or service connections are reachable.",
      "Push and run deploy.",
    ],
  },
  node_version: {
    cause: "The Node.js version used for the build does not satisfy a dependency or the project's engines requirement.",
    fix: [
      "Set \"engines\": { \"node\": \">=20\" } (use the version your dependencies need) in package.json.",
      "Or add a .nvmrc / .node-version file, or pin the version in the Dockerfile.",
      "Push and run deploy.",
    ],
  },
  memory: {
    cause: "The build or app was killed for running out of memory (heap out of memory, exit 137, OOMKilled).",
    fix: [
      "Reduce build memory: disable source maps in production, lower build concurrency, split very large bundles, avoid running type checks and tests inside the build.",
      "Set NODE_OPTIONS=--max-old-space-size=<MB> (as a build variable) to a value below the plan's memory limit.",
      "Free-plan builds are limited to 2 GB RAM and 1 CPU core; paid plans (Starter and above) build with up to 8 GB. If it still fails on the free plan, upgrade to Starter.",
    ],
  },
  source_access: {
    cause: "DeployVera could not read the Git repository (authentication failed, repository not found or access revoked).",
    fix: [
      "Check that the repository still exists and the branch name is correct.",
      "Reconnect the Git provider (GitHub/GitLab/Gitea) or re-authorize repository access in the DeployVera panel. This cannot be fixed through the MCP server.",
      "Then run deploy again.",
    ],
  },
  dependencies: {
    cause: "Installing dependencies failed because the lockfile and package.json disagree, or a version cannot be resolved or verified.",
    fix: [
      "Run npm install (or pnpm install) locally, commit the updated lockfile, and push.",
      "For ERESOLVE conflicts, align the conflicting versions or add an \"overrides\" entry; for ETARGET, the requested version does not exist: fix the version.",
      "For EINTEGRITY, regenerate the lockfile entry for the failing package.",
    ],
  },
  publish_directory: {
    cause: "Static site mode: the publish directory was not found in the build output.",
    fix: [
      "Run the project's build command locally and note the folder it writes (for example dist, build or out).",
      "Set that folder as the publish directory in the project's build settings in the DeployVera panel (use / for a site without a build step).",
      "Run deploy again.",
    ],
  },
  configuration: {
    cause: "A required environment variable is missing or invalid.",
    fix: [
      "Find the variable name in the log tail, then compare with list_env_vars (keys only).",
      "Set it with set_env_vars (pass build_time=true if it is needed while building, e.g. NEXT_PUBLIC_* or VITE_*).",
      "Run deploy again.",
    ],
  },
  missing_module: {
    cause: "Node could not find a module that the code imports.",
    fix: [
      "Check the module name in the log tail. If it is a package, add it to dependencies (not only devDependencies) and commit the lockfile.",
      "If it is a local file, check the path and its case (Linux is case-sensitive) and that the file is committed.",
      "Push and run deploy.",
    ],
  },
  compile: {
    cause: "The code failed to compile (TypeScript/type error, syntax error or unresolved import).",
    fix: [
      "Reproduce locally with the project's build command (for example npm run build) and fix the first reported error shown in the log tail.",
      "Commit, push and run deploy.",
    ],
  },
  unknown: {
    cause: "The API could not classify this failure automatically.",
    fix: [
      "Read the log tail below for the first error line (search for ERR, error, failed, fatal).",
      "Reproduce locally with the project's build command and start command.",
      "Call get_build_logs with a larger tail if the cause is not in the excerpt.",
    ],
  },
};

const STARTUP_WARNINGS = {
  missing_start: "Startup warning: no start command was found. Add a \"start\" script to package.json.",
  development_start: "Startup warning: the start command runs a development server (next dev / nodemon). Use a production start command (for example \"next start\" or \"node dist/index.js\").",
};

/** Builds the explanation block for a reason code (unknown codes fall back to `unknown`). */
export function explainReason(code, confidence = "possible", startupWarning = null) {
  const known = Object.hasOwn(FAILURE_REASONS, code);
  const entry = FAILURE_REASONS[known ? code : "unknown"];
  return {
    code: known ? code : "unknown",
    confidence,
    cause: entry.cause,
    fix_steps: entry.fix,
    ...(startupWarning && STARTUP_WARNINGS[startupWarning] ? { startup_warning: STARTUP_WARNINGS[startupWarning] } : {}),
  };
}
