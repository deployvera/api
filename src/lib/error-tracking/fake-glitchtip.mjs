import http from "node:http";

/** Test için sahte GlitchTip (Sentry uyumlu alt küme). Gerçek sunucuya hiç bağlanılmaz. */
export async function startFakeGlitchTip({ token = "bot-token-for-tests", defaultKey = true } = {}) {
  const state = {
    orgs: new Map(), // slug -> { name, teams:Set, projects: Map(slug -> project) }
    issues: new Map(), // id -> issue
    calls: [], // { method, path, body }
    failures: [], // { match: RegExp(method+" "+path), status, times }
    hang: null, // RegExp: bağlantı açık kalır (zaman aşımı testi)
    seq: 100,
    registrationOpen: true, // GlitchTip ENABLE_USER_REGISTRATION
    users: new Set(), // kayıt kapalıyken davet edilebilecek mevcut GlitchTip hesapları
    authFailures: 0,
  };
  const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };
  const findProject = (org, slug) => state.orgs.get(org)?.projects.get(slug);

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${token}`) { state.authFailures += 1; return send(res, 401, { detail: "no" }); }
      const url = new URL(req.url, "http://x");
      const path = url.pathname;
      const key = `${req.method} ${path}`;
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* yok */ }
      state.calls.push({ method: req.method, path, query: url.search, body });
      if (state.hang && state.hang.test(key)) return; // yanıt yok
      const fail = state.failures.find((f) => f.match.test(key) && f.times > 0);
      if (fail) { fail.times -= 1; return send(res, fail.status, { detail: "secret upstream detail s3cr3t" }); }
      let m;
      if (key === "POST /api/0/organizations/") {
        let slug = slugify(body.name);
        while (state.orgs.has(slug)) slug += "-x";
        state.orgs.set(slug, { name: body.name, teams: new Set(), projects: new Map() });
        return send(res, 201, { slug, name: body.name, id: String(++state.seq) });
      }
      if ((m = path.match(/^\/api\/0\/organizations\/([^/]+)\/$/)) && req.method === "DELETE") {
        if (!state.orgs.delete(m[1])) return send(res, 404, {});
        return send(res, 204);
      }
      if ((m = path.match(/^\/api\/0\/organizations\/([^/]+)\/members\/$/)) && req.method === "POST") {
        const org = state.orgs.get(m[1]);
        if (!org) return send(res, 404, {});
        org.members ??= new Map();
        if (!state.registrationOpen && !state.users.has(body.email)) return send(res, 403, { detail: "Only existing users may be invited" });
        if (org.members.has(body.email)) return send(res, 409, {});
        // GlitchTip 7 yalnız teamRoles[].teamSlug okur; eski `teams` alanı yok sayılır.
        const teams = Array.isArray(body.teamRoles) ? body.teamRoles.map((t) => t.teamSlug) : [];
        org.members.set(body.email, { orgRole: body.orgRole, teams });
        return send(res, 201, { email: body.email });
      }
      if ((m = path.match(/^\/api\/0\/organizations\/([^/]+)\/teams\/$/)) && req.method === "POST") {
        if (!state.orgs.has(m[1])) return send(res, 404, {});
        state.orgs.get(m[1]).teams.add(body.slug);
        return send(res, 201, { slug: body.slug });
      }
      if ((m = path.match(/^\/api\/0\/teams\/([^/]+)\/([^/]+)\/projects\/$/)) && req.method === "POST") {
        const org = state.orgs.get(m[1]);
        if (!org || !org.teams.has(m[2])) return send(res, 404, {});
        const slug = slugify(body.name);
        const project = {
          id: String(++state.seq), slug, name: body.name, platform: body.platform, eventThrottleRate: body.eventThrottleRate,
          keys: defaultKey ? [{ id: String(++state.seq), public: `pub${state.seq}0123456789abcdef`, name: "Default", isActive: true, rateLimit: null }] : [],
          alerts: [],
        };
        org.projects.set(slug, project);
        return send(res, 201, { id: project.id, slug, name: body.name });
      }
      if ((m = path.match(/^\/api\/0\/projects\/([^/]+)\/([^/]+)\/$/)) && (req.method === "GET" || req.method === "PUT")) {
        const p = findProject(m[1], m[2]);
        if (!p) return send(res, 404, {});
        if (req.method === "PUT") {
          if (!body?.name) return send(res, 400, { name: ["required"] });
          p.name = body.name;
          if (body.eventThrottleRate !== undefined) p.eventThrottleRate = body.eventThrottleRate;
        }
        return send(res, 200, { id: p.id, slug: p.slug, name: p.name, platform: p.platform, eventThrottleRate: p.eventThrottleRate });
      }
      if ((m = path.match(/^\/api\/0\/projects\/([^/]+)\/([^/]+)\/keys\/(?:([^/]+)\/)?$/))) {
        const p = findProject(m[1], m[2]);
        if (!p) return send(res, 404, {});
        if (req.method === "GET" && !m[3]) return send(res, 200, p.keys);
        if (req.method === "POST" && !m[3]) {
          const k = { id: String(++state.seq), public: `pub${state.seq}0123456789abcdef`, name: body.name, isActive: true, rateLimit: body.rateLimit };
          p.keys.push(k);
          return send(res, 201, k);
        }
        if (req.method === "PUT" && m[3]) {
          const k = p.keys.find((x) => x.id === m[3]);
          if (!k) return send(res, 404, {});
          if (body.name) k.name = body.name;
          if (body.rateLimit) k.rateLimit = body.rateLimit;
          return send(res, 200, k);
        }
      }
      if ((m = path.match(/^\/api\/0\/projects\/([^/]+)\/([^/]+)\/alerts\/$/)) && req.method === "POST") {
        const p = findProject(m[1], m[2]);
        if (!p) return send(res, 404, {});
        p.alerts.push(body);
        return send(res, 201, { id: String(++state.seq) });
      }
      if ((m = path.match(/^\/api\/0\/projects\/([^/]+)\/([^/]+)\/issues\/$/)) && req.method === "GET") {
        const p = findProject(m[1], m[2]);
        if (!p) return send(res, 404, {});
        const status = (url.searchParams.get("query") ?? "is:unresolved").replace("is:", "");
        const limit = Number(url.searchParams.get("limit") ?? 25);
        const offset = Number((url.searchParams.get("cursor") ?? "0:0:0").split(":")[1] ?? 0);
        const all = [...state.issues.values()].filter((i) => String(i.project.id) === p.id && i.status === status);
        const page = all.slice(offset, offset + limit);
        const more = offset + limit < all.length;
        const link = `<http://x/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <http://x/?cursor=0:${offset + limit}:0>; rel="next"; results="${more}"; cursor="0:${offset + limit}:0"`;
        return send(res, 200, page, { link });
      }
      if ((m = path.match(/^\/api\/0\/organizations\/([^/]+)\/issues\/(\d+)\/(events\/latest\/)?$/))) {
        const issue = state.issues.get(m[2]); // BİLEREK kuruluşa bakmaz: istemci tarafı doğrulaması sınanır
        if (!issue) return send(res, 404, {});
        if (m[3]) return send(res, 200, issue.latestEvent ?? {});
        if (req.method === "GET") return send(res, 200, issue);
        if (req.method === "PUT") { issue.status = body.status; return send(res, 200, { status: issue.status }); }
      }
      return send(res, 404, { detail: "unhandled" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;

  function seedIssue(org, projectSlug, over = {}) {
    const p = findProject(org, projectSlug);
    const id = String(++state.seq);
    const issue = {
      id, title: `TypeError ${id}`, culprit: "app.js in handler", level: "error", count: "7", status: "unresolved", type: "error",
      firstSeen: "2026-12-01T10:00:00Z", lastSeen: "2026-12-08T10:00:00Z", shortId: "X-1", userCount: 3, permalink: "http://glitchtip/secret-link",
      project: { id: Number(p.id), slug: p.slug, name: p.name },
      latestEvent: {
        eventID: `ev${id}`, dateCreated: "2026-12-08T10:00:00Z", message: "boom", platform: "node",
        release: { version: "1.2.3" },
        user: { id: "u1", email: "victim@example.com", ip_address: "203.0.113.9" },
        contexts: { os: { name: "Linux" } },
        context: { dbPassword: "hunter2" },
        tags: [{ key: "environment", value: "production" }, { key: "browser", value: "Chrome" }, { key: "user.email", value: "victim@example.com" }, { key: "auth_token", value: "abc" }],
        entries: [
          { type: "exception", data: { values: [{ type: "TypeError", value: "x is undefined", stacktrace: { frames: [
            { filename: "/app/a.js", function: "f", lineNo: 10, colNo: 4, inApp: true, vars: { password: "hunter2" }, context: [[1, "secret code"]] },
            { filename: "/app/b.js", function: "g", lineNo: 20, colNo: 1, inApp: false } ] } }] } },
          { type: "request", data: { url: "https://shop.example/api/pay?token=SECRET#frag", method: "post", headers: [["Cookie", "sid=ABC"], ["Authorization", "Bearer XYZ"]], cookies: [["sid", "ABC"]], data: { card: "4242" }, env: { SECRET_KEY: "k" } } },
        ],
      },
      ...over,
    };
    state.issues.set(id, issue);
    return issue;
  }

  return { url, token, state, seedIssue, findProject, close: () => new Promise((r) => server.close(r)), closeAllConnections: () => server.closeAllConnections?.() };
}
