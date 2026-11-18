import assert from "node:assert/strict";
import { suspendServicesForUser } from "./user-suspension.js";

function fakeDeps({ services = [{ id: "s1" }, { id: "s2" }], failStatus = [], failStop = [] } = {}) {
  const calls = [];
  const warnings = [];
  return {
    calls,
    warnings,
    deps: {
      listServices: async (userId) => { calls.push(["list", userId]); return services; },
      setServiceStatus: async (id, status) => {
        calls.push(["status", id, status]);
        if (failStatus.includes(id)) throw new Error("db down");
      },
      stopDeployments: async (userId, id) => {
        calls.push(["stopDeployments", userId, id]);
        if (failStop.includes(id)) throw new Error("coolify down");
      },
      stopDatabases: async (userId, id) => { calls.push(["stopDatabases", userId, id]); },
      logger: { warn: (message) => warnings.push(message) },
    },
  };
}

// Askıya alma: her ACTIVE hizmet askıya alınır, dağıtımları ve veritabanları durur.
const suspend = fakeDeps();
assert.deepEqual(await suspendServicesForUser("u1", "SUSPENDED", suspend.deps), ["s1", "s2"]);
assert.deepEqual(suspend.calls, [
  ["list", "u1"],
  ["status", "s1", "SUSPENDED"], ["stopDeployments", "u1", "s1"], ["stopDatabases", "u1", "s1"],
  ["status", "s2", "SUSPENDED"], ["stopDeployments", "u1", "s2"], ["stopDatabases", "u1", "s2"],
]);

// Engellenen hesapta da aynısı olur.
const banned = fakeDeps({ services: [{ id: "s9" }] });
assert.deepEqual(await suspendServicesForUser("u2", "BANNED", banned.deps), ["s9"]);

// Hesabı yeniden açmak hizmetlere dokunmaz; hangisinin ödeme yüzünden askıda olduğu bilinmez.
const reactivate = fakeDeps();
assert.deepEqual(await suspendServicesForUser("u1", "ACTIVE", reactivate.deps), []);
assert.deepEqual(reactivate.calls, [], "no lookup and no change when the account is reopened");

// Coolify'a ulaşılamaması diğer hizmetleri engellemez; hizmet yine askıda sayılır.
const coolifyDown = fakeDeps({ failStop: ["s1"] });
assert.deepEqual(await suspendServicesForUser("u1", "SUSPENDED", coolifyDown.deps), ["s1", "s2"]);
assert.ok(coolifyDown.calls.some((c) => c[0] === "stopDeployments" && c[2] === "s2"));
assert.match(coolifyDown.warnings.join("\n"), /durdurulamadı \(s1\): coolify down/);

// Durumu yazılamayan hizmet durdurulmaz ve listeye girmez; sıradakiler devam eder.
const statusFails = fakeDeps({ failStatus: ["s1"] });
assert.deepEqual(await suspendServicesForUser("u1", "SUSPENDED", statusFails.deps), ["s2"]);
assert.ok(!statusFails.calls.some((c) => c[0] !== "status" && c[2] === "s1"), "s1 is not stopped without a stored status");
assert.match(statusFails.warnings.join("\n"), /askıya alınamadı \(s1\): db down/);

// Hizmeti olmayan hesap sorunsuz geçer.
assert.deepEqual(await suspendServicesForUser("u3", "SUSPENDED", fakeDeps({ services: [] }).deps), []);

// Denetim suspension/collaborator-projects-not-stopped: hizmet sahipliğinden bağımsız hesap süpürmesi, hedef hesap için bir kez çalışır.
{
  const sweep = fakeDeps({ services: [] });
  const swept = [];
  sweep.deps.stopAccountDeployments = async (userId) => { swept.push(userId); };
  await suspendServicesForUser("u7", "BANNED", sweep.deps);
  assert.deepEqual(swept, ["u7"], "yalnız askıya alınan hesap için çağrılır (hizmeti olmasa da)");
  await suspendServicesForUser("u7", "ACTIVE", sweep.deps);
  assert.deepEqual(swept, ["u7"], "hesap yeniden açılırken çağrılmaz");
  const failing = fakeDeps();
  failing.deps.stopAccountDeployments = async () => { throw new Error("coolify down"); };
  assert.deepEqual(await suspendServicesForUser("u1", "SUSPENDED", failing.deps), ["s1", "s2"], "süpürme hatası askıyı bozmaz");
  assert.match(failing.warnings.join("\n"), /hesap dağıtımları durdurulamadı \(u1\): coolify down/);
}

console.log("✓ user suspension: owned ACTIVE services are suspended and stopped; reopening the account changes nothing");
