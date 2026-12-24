import assert from "node:assert/strict";
import { buildSentryOptions, resolveRelease, initGlitchtip, glitchtipEnabled, attachExpressErrorHandler, flushGlitchtip, captureEvent, TRACES_SAMPLE_RATE } from "./sentry.js";

// DSN yok: SDK kapalı, ağ yok, hata yok.
assert.equal(buildSentryOptions({}), null);
assert.equal(initGlitchtip({}), false);
assert.equal(glitchtipEnabled(), false);
assert.equal(attachExpressErrorHandler({}), false);
assert.equal(await flushGlitchtip(10), true);
assert.doesNotThrow(() => captureEvent({ message: "x" }));

const options = buildSentryOptions({ GLITCHTIP_DSN: "https://k@glitchtip.invalid/1", SOURCE_COMMIT: "a".repeat(40) });
assert.equal(options.sendDefaultPii, false);
assert.equal(options.tracesSampleRate, 0.05);
assert.equal(TRACES_SAMPLE_RATE, 0.05);
assert.equal(options.environment, "production");
assert.equal(options.release, "a".repeat(12));
assert.equal(options.profilesSampleRate, undefined);
assert.equal(options.replaysSessionSampleRate, undefined);
assert.equal(options.includeLocalVariables, false);
assert.equal(typeof options.beforeSend, "function");
assert.equal(typeof options.beforeBreadcrumb, "function");
const kept = options.integrations([{ name: "Console" }, { name: "OnUnhandledRejection" }, { name: "Http" }]).map((i) => i.name);
assert.deepEqual(kept.slice(0, 1), ["Http"]);
assert.ok(!kept.includes("Console"));
assert.equal(resolveRelease({ GLITCHTIP_RELEASE: "v1" , SOURCE_COMMIT: "z" }), "v1");
assert.equal(resolveRelease({}), undefined);
// beforeSend kullanıcıyı ve gövdeyi atar
const sent = options.beforeSend({ user: { email: "a@b.co" }, request: { data: "x" } });
assert.equal(sent.user, undefined);
assert.equal(sent.request.data, undefined);

console.log("glitchtip sentry smoke ok");
