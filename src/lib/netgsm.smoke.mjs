import assert from "node:assert/strict";
import { netgsmConfigured, netgsmNumber, sendNetgsmOtp } from "./netgsm.js";

assert.equal(netgsmNumber("+90 (555) 111 22 33"), "5551112233");
assert.equal(netgsmNumber("0555 111 22 33"), "5551112233");
assert.throws(() => netgsmNumber("2125551212"), /NETGSM_PHONE_INVALID/);
assert.equal(netgsmConfigured({ INTERNAL_MODE: "false", NETGSM_USERCODE: "u", NETGSM_PASSWORD: "p", NETGSM_MSGHEADER: "INTERNAL" }), false);

let request;
const env = { INTERNAL_MODE: "true", NETGSM_USERCODE: "8500000000", NETGSM_PASSWORD: "secret", NETGSM_MSGHEADER: "INTERNAL" };
const sent = await sendNetgsmOtp({
  to: "+905551112233",
  otp: "123456",
  env,
  fetchImpl: async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ code: "00", jobid: "job-1" }) };
  },
});
assert.equal(sent.delivered, true);
assert.equal(request.url, "https://api.netgsm.com.tr/sms/rest/v2/otp");
assert.equal(request.options.headers.Authorization, `Basic ${Buffer.from("8500000000:secret").toString("base64")}`);
assert.deepEqual(JSON.parse(request.options.body), {
  msgheader: "INTERNAL",
  msg: "Örnek Workspace dogrulama kodunuz: 123456",
  no: "5551112233",
  appname: "Örnek Workspace",
});
