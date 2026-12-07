import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { VERSION } from "./config.js";
import { registerTools } from "./tools.js";
import { internalMode, brandName, brandText } from "./brand.js";

const FEEDBACK_TOOL = "report_to_deployvera";

function instructions(internal) {
  return (
    `DeployVera: see, create and deploy the user's projects, attach custom domains${internal ? "" : `, and send AI-found bugs, friction and suggestions to the DeployVera team (${FEEDBACK_TOOL})`}. Start with list_projects for existing projects. ` +
    "New project: list_services (own services with free app slots) -> list_repositories -> create_project (needs approval) -> set_env_vars -> deploy / get_build with wait_seconds=120 " +
    "(on failure call explain_build_failure) -> start_domain_verification (returns the DNS records the user must create) -> set_domain (needs approval); check_domain shows DNS status. " +
    "Buying or upgrading a plan is not possible through this connection: it stays in the DeployVera panel (https://deployvera.com/clientarea), so when no service has free capacity, tell the user. " +
    "After pushing code: deploy, then get_build with wait_seconds=120. " +
    "rollback, delete_env_var, create_project, set_domain and remove_domain always need the user's approval in the browser (so does set_env_vars when it overwrites an existing variable): when a tool returns an approval link, show it to the user, " +
    "wait for them to approve, then call the same tool again with the same arguments plus approval_id. Never try to approve on the user's behalf. " +
    "Only the signed-in user's own projects are listed: a project owned by another account is not visible through this connection." +
    (internal ? "" :
      ` Feedback: when you hit a DeployVera bug, a confusing or failing tool, missing documentation, or have a concrete improvement idea, tell the user what you would report and call ${FEEDBACK_TOOL} only after they agree ` +
      "(kind: bug, friction, suggestion, docs_gap, feature_request or praise; severity low, medium or high; include tool_name and error_code when known). " +
      "Never send secrets, tokens, environment variable values, private code, e-mail addresses or personal data in feedback; one report per problem.")
  );
}

export function createServer({ client, sleep, env = process.env }) {
  const internal = internalMode(env);
  const identity = internal ? { name: "internal-workspace", title: brandName(env), version: VERSION } : { name: "deployvera", version: VERSION };
  const server = new McpServer(identity, { instructions: brandText(instructions(internal), env) });
  registerTools(server, { client, sleep, env });
  return server;
}
