import { removeServiceProject } from "./service-project-cleanup.js";

const calls = [];
const removed = await removeServiceProject("project-uuid", async (uuid) => {
  calls.push(uuid);
});
if (!removed.deleted || calls.join(",") !== "project-uuid") {
  console.error("✗ hizmete ait Coolify projesi silinmedi");
  process.exit(1);
}

const missing = await removeServiceProject("project-missing", async () => {
  throw Object.assign(new Error("not found"), { status: 404 });
});
if (missing.deleted || missing.reason !== "ALREADY_MISSING") {
  console.error("✗ daha önce silinmiş proje idempotent kabul edilmedi");
  process.exit(1);
}

let unexpectedFailurePassed = false;
try {
  await removeServiceProject("project-broken", async () => {
    throw Object.assign(new Error("backend unavailable"), { status: 503 });
  });
} catch (error) {
  unexpectedFailurePassed = error.status === 503;
}
if (!unexpectedFailurePassed) {
  console.error("✗ gerçek Coolify silme hatası gizlendi");
  process.exit(1);
}

console.log("✓ service project cleanup smoke test passed");
