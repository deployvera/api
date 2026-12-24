import express, { Router } from "express";
import sql from "../config/db.js";
import { sendAgentAccessGrantedMail } from "./mailer.js";
import { internalBrandName, internalMode } from "./internal-mode.js";
import {
  OAUTH_ACCESS_TTL_SECONDS, OAUTH_GRANT_DAYS, OAUTH_DEFAULT_GRANT_DAYS, OAUTH_MAX_ACTIVE_GRANTS,
  agentOAuthEnabled, authorizationServerMetadata, buildRedirect, canonicalResource, generateAccessToken,
  generateAuthCode, generateRefreshToken, hashSecret, isValidCodeChallenge, narrowScopes,
  parseAuthCode, parseRefreshToken, parseRequestedScopes, redirectDisplayHost,
  redirectUriMatches, resourceMatches, validateRegistration, verifyPkce, verifiedClientDomain,
} from "./agent-oauth.js";
import {
  consumeCode, issueGrant, listActiveGrants, markCodeUsed, publicGrant, refreshTokens, registerClient,
  resolveClient, revokeByToken, revokeGrant, storeCode, usedCodeInfo,
} from "./agent-oauth-store.js";

const notFound = (_req, res) => res.status(404).json({ status: "Not found" });
const gate = (req, res, next) => (agentOAuthEnabled() ? next() : notFound(req, res));

// Genel hata sarmalayıcısı `error` alanını siler; OAuth hata gövdesi (RFC 6749 `error`) ham gönderilir.
const sendRaw = (res, status, body) => res.status(status).type("application/json").send(JSON.stringify(body));

function oauthError(res, status, error, description) {
  res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
  return sendRaw(res, status, { error, ...(description ? { error_description: description } : {}) });
}

const publicCors = (req, res, next) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
    "Access-Control-Max-Age": "600",
  });
  return req.method === "OPTIONS" ? res.sendStatus(204) : next();
};

/**
 * AS kök yolları: well-known, register, token, revoke. Genel CORS (kimlik bilgisi yok) uygular;
 * tarayıcı tabanlı MCP istemcileri için çerezli CORS politikasından önce bağlanmalıdır.
 */
export function createOauthPublicRouter({ rateLimit, clientIp }) {
  const r = Router();
  const tokenLimiter = rateLimit({ name: "oauth-token", max: 60, windowSeconds: 60, keyFrom: clientIp });
  const registerLimiter = rateLimit({ name: "oauth-register", max: 10, windowSeconds: 3600, keyFrom: clientIp });
  const revokeLimiter = rateLimit({ name: "oauth-revoke", max: 60, windowSeconds: 60, keyFrom: clientIp });
  const form = express.urlencoded({ extended: false, limit: "8kb" });
  const tokenBody = [form, express.json({ limit: "8kb" })];

  r.get("/.well-known/oauth-authorization-server", publicCors, gate, (_req, res) => res.json(authorizationServerMetadata()));
  r.options(["/oauth/token", "/oauth/register", "/oauth/revoke", "/.well-known/oauth-authorization-server"], publicCors);

  r.post("/oauth/register", publicCors, gate, registerLimiter, express.json({ limit: "8kb" }), async (req, res) => {
    const input = validateRegistration(req.body);
    if (!input.ok) return oauthError(res, 400, input.error, input.description);
    try {
      const clientId = await registerClient(input);
      res.status(201).json({
        client_id: clientId, client_name: input.name, redirect_uris: input.redirectUris,
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        token_endpoint_auth_method: "none", client_id_issued_at: Math.floor(Date.now() / 1000),
      });
    } catch (error) {
      console.error("[oauth] istemci kaydı başarısız:", error.message);
      oauthError(res, 500, "server_error");
    }
  });

  r.post("/oauth/token", publicCors, gate, tokenLimiter, ...tokenBody, async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const str = (k) => (typeof body[k] === "string" && body[k] !== "" ? body[k] : undefined);
    try {
      if (str("grant_type") === "authorization_code") return await exchangeCode(str, res);
      if (str("grant_type") === "refresh_token") return await exchangeRefresh(str, res);
      return oauthError(res, 400, "unsupported_grant_type");
    } catch (error) {
      console.error("[oauth] jeton uç noktası hatası:", error.message);
      return oauthError(res, 500, "server_error");
    }
  });

  r.post("/oauth/revoke", publicCors, gate, revokeLimiter, form, async (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const clientId = typeof req.body?.client_id === "string" && req.body.client_id ? req.body.client_id : null;
    try {
      if (/^dv[or]_[A-Za-z0-9_-]{43}$/.test(token)) await revokeByToken(hashSecret(token), clientId);
    } catch (error) {
      console.error("[oauth] iptal başarısız:", error.message);
      return oauthError(res, 500, "server_error");
    }
    res.set("Cache-Control", "no-store").status(200).json({});
  });

  return r;
}

function tokenResponse(res, { access, refresh, expiresAt, scopes }) {
  const expiresIn = Math.max(1, Math.min(OAUTH_ACCESS_TTL_SECONDS, Math.round((new Date(expiresAt).getTime() - Date.now()) / 1000)));
  res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
  return res.json({ access_token: access, token_type: "Bearer", expires_in: expiresIn, refresh_token: refresh, scope: scopes.join(" ") });
}

async function exchangeCode(str, res) {
  const code = parseAuthCode(str("code"));
  const clientId = str("client_id");
  const redirectUri = str("redirect_uri");
  const verifier = str("code_verifier");
  if (!code || !clientId || !redirectUri || !verifier) return oauthError(res, 400, "invalid_request", "code, client_id, redirect_uri ve code_verifier gerekli");
  const record = await consumeCode(code);
  if (!record) {
    // Kullanılmış kodun yeniden sunulması: o koddan doğan bağlantı iptal edilir.
    const used = await usedCodeInfo(code);
    if (used) {
      await revokeGrant(used.userId, used.grantId);
      console.warn(`[oauth] yetkilendirme kodu yeniden kullanıldı; bağlantı iptal edildi (${used.grantId})`);
    }
    return oauthError(res, 400, "invalid_grant");
  }
  if (record.clientId !== clientId || record.redirectUri !== redirectUri || !verifyPkce(verifier, record.challenge)) {
    return oauthError(res, 400, "invalid_grant");
  }
  const resource = str("resource");
  if (resource !== undefined && (!resourceMatches(resource) || canonicalResource(resource) !== record.resource)) {
    return oauthError(res, 400, "invalid_target");
  }
  const access = generateAccessToken();
  const refresh = generateRefreshToken();
  const issued = await issueGrant({
    userId: record.userId, clientId, clientName: record.clientName, scopes: record.scopes,
    requireDeployApproval: record.requireDeployApproval, days: record.days,
    accessHash: hashSecret(access), accessSeconds: OAUTH_ACCESS_TTL_SECONDS, refreshHash: hashSecret(refresh),
  });
  if (!issued) return oauthError(res, 400, "invalid_grant");
  await markCodeUsed(code, { userId: record.userId, grantId: issued.grantId });
  // Güvenlik bildirimi (en iyi çaba): hesap sahibi yeni OAuth bağlantısını fark edebilsin.
  void notifyGrantCreated(record.userId, record.clientName);
  return tokenResponse(res, { access, refresh, expiresAt: issued.accessExpiresAt, scopes: record.scopes });
}

async function notifyGrantCreated(userId, clientName) {
  try {
    const [user] = await sql`SELECT * FROM auth_find_by_id(${userId})`;
    if (user?.email) await sendAgentAccessGrantedMail({ to: user.email, kind: "oauth", label: clientName });
  } catch (error) {
    console.warn(`[mail] OAuth bağlantı bildirimi gönderilemedi: ${error.message}`);
  }
}

async function exchangeRefresh(str, res) {
  const refreshToken = parseRefreshToken(str("refresh_token"));
  const clientId = str("client_id");
  if (!refreshToken || !clientId) return oauthError(res, 400, refreshToken || str("refresh_token") ? "invalid_request" : "invalid_grant");
  const scopeRaw = str("scope");
  const scopes = scopeRaw === undefined ? null : parseRequestedScopes(scopeRaw);
  if (scopeRaw !== undefined && !scopes) return oauthError(res, 400, "invalid_scope");
  const resource = str("resource");
  if (resource !== undefined && !resourceMatches(resource)) return oauthError(res, 400, "invalid_target");
  const access = generateAccessToken();
  const refresh = generateRefreshToken();
  const result = await refreshTokens({
    refreshHash: hashSecret(refreshToken), clientId, scopes,
    newAccessHash: hashSecret(access), accessSeconds: OAUTH_ACCESS_TTL_SECONDS, newRefreshHash: hashSecret(refresh),
  });
  if (result.status === "reuse") console.warn(`[oauth] eski yenileme jetonu yeniden kullanıldı; bağlantı iptal edildi (${result.grantId})`);
  if (result.status === "invalid_scope") return oauthError(res, 400, "invalid_scope");
  if (result.status !== "ok") return oauthError(res, 400, "invalid_grant");
  return tokenResponse(res, { access, refresh, expiresAt: result.accessExpiresAt, scopes: result.scopes });
}

/** Oturumla çalışan yetkilendirme (önizleme/onay/ret) ve bağlantı yönetimi uçları (/api altında). */
export function createAgentOAuthSessionRouter({ requireAuth, requireAccountReauth, rateLimit, adminWithoutMfa }) {
  const r = Router();
  const authLimiter = rateLimit({ name: "oauth-authorize", max: 60, windowSeconds: 60, keyFrom: (req) => req.user.id });
  const uuidOk = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** İstemci/yönlendirme/PKCE/kaynak/kapsam doğrulaması; doğrulanmamış redirect'e ASLA yönlendirmez. */
  async function validateAuthorize(p) {
    const clientId = typeof p.client_id === "string" ? p.client_id : "";
    const client = clientId ? await resolveClient(clientId) : null;
    if (!client) return { status: 400, error: "invalid_client", description: "Bilinmeyen istemci" };
    const redirectUri = typeof p.redirect_uri === "string" ? p.redirect_uri : "";
    if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
      return { status: 400, error: "invalid_request", description: "redirect_uri kayıtlı değil" };
    }
    const state = typeof p.state === "string" ? p.state : undefined;
    const fail = (error, description) => ({
      status: 400, error, description,
      redirectTo: buildRedirect(redirectUri, { error, error_description: description, state: state?.slice(0, 512) }),
    });
    if (state !== undefined && state.length > 512) return fail("invalid_request", "state çok uzun");
    if (p.response_type !== undefined && p.response_type !== "code") return fail("unsupported_response_type");
    if (p.code_challenge_method !== "S256" || !isValidCodeChallenge(p.code_challenge)) return fail("invalid_request", "PKCE S256 zorunlu");
    if (typeof p.resource !== "string" || !resourceMatches(p.resource)) return fail("invalid_target", "resource geçersiz");
    const requestedScopes = parseRequestedScopes(p.scope);
    if (!requestedScopes) return fail("invalid_scope");
    return {
      ok: true, client, redirectUri, state, requestedScopes,
      challenge: p.code_challenge, resource: canonicalResource(p.resource),
    };
  }

  const sendInvalid = (res, v) => sendRaw(res, v.status, {
    error: v.error, ...(v.description ? { error_description: v.description } : {}), ...(v.redirectTo ? { redirectTo: v.redirectTo } : {}),
  });

  r.get("/oauth/authorize/preview", gate, requireAuth, authLimiter, async (req, res) => {
    try {
      const v = await validateAuthorize(req.query);
      if (!v.ok) return sendInvalid(res, v);
      const verifiedDomain = verifiedClientDomain(v.client, v.redirectUri);
      res.json({
        client: {
          id: v.client.clientId, name: v.client.name, host_of_redirect: redirectDisplayHost(v.redirectUri),
          ...(v.client.logoUri ? { logo: v.client.logoUri } : {}),
          // Yalnız CIMD + aynı https ana makinesine dönüş: kimlik o alan adıyla bağlı (ör. claude.ai).
          ...(verifiedDomain ? { verified: true, verified_domain: verifiedDomain } : { verified: false }),
        },
        scopes: v.requestedScopes,
        resourceName: internalMode() ? `${internalBrandName()} MCP` : "DeployVera MCP",
        grantDays: OAUTH_GRANT_DAYS,
        ...(await adminWithoutMfa(req.user.id) ? { mfaRequired: true } : {}),
      });
    } catch (error) {
      console.error("[oauth] önizleme başarısız:", error.message);
      sendRaw(res, 500, { error: "server_error" });
    }
  });

  r.post("/oauth/authorize/deny", gate, requireAuth, authLimiter, async (req, res) => {
    try {
      const v = await validateAuthorize(req.body || {});
      if (!v.ok) return sendInvalid(res, v);
      res.json({ redirectTo: buildRedirect(v.redirectUri, { error: "access_denied", state: v.state }) });
    } catch (error) {
      console.error("[oauth] ret başarısız:", error.message);
      sendRaw(res, 500, { error: "server_error" });
    }
  });

  r.post("/oauth/authorize/approve", gate, requireAuth, async (req, res, next) => {
    try {
      if (await adminWithoutMfa(req.user.id)) {
        return res.status(403).json({ status: "Administrator accounts need MFA enabled to authorize agents", code: "ADMIN_MFA_REQUIRED" });
      }
      return next();
    } catch (error) {
      console.error("[oauth] rol/MFA doğrulanamadı:", error.message);
      return res.status(503).json({ status: "Authorization unavailable", code: "AUTHORIZATION_UNAVAILABLE" });
    }
  }, authLimiter, async (req, res, next) => {
    // Yeniden doğrulama tüketilmeden önce parametreleri doğrula (hatalı istek hakkı yakmasın).
    try {
      const body = req.body || {};
      const v = await validateAuthorize(body);
      if (!v.ok) return sendInvalid(res, v);
      const scopes = narrowScopes(v.requestedScopes, body.scopes);
      if (!scopes) return sendRaw(res, 400, { error: "invalid_scope", error_description: "scopes istenen kümenin alt kümesi olmalı ve read içermeli" });
      const days = body.expiresInDays === undefined ? OAUTH_DEFAULT_GRANT_DAYS : body.expiresInDays;
      if (!OAUTH_GRANT_DAYS.includes(days)) return sendRaw(res, 400, { error: "invalid_request", error_description: "expiresInDays 30 veya 90" });
      if (body.requireDeployApproval !== undefined && typeof body.requireDeployApproval !== "boolean") {
        return sendRaw(res, 400, { error: "invalid_request", error_description: "requireDeployApproval boolean olmalı" });
      }
      req.oauthApproval = { v, scopes, days, requireDeployApproval: body.requireDeployApproval === true };
      return next();
    } catch (error) {
      console.error("[oauth] onay doğrulaması başarısız:", error.message);
      return sendRaw(res, 500, { error: "server_error" });
    }
  }, requireAccountReauth, async (req, res) => {
    const { v, scopes, days, requireDeployApproval } = req.oauthApproval;
    try {
      if ((await listActiveGrants(req.user.id)).length >= OAUTH_MAX_ACTIVE_GRANTS) {
        return res.status(409).json({ status: "Active connection limit reached", code: "GRANT_LIMIT" });
      }
      const code = generateAuthCode();
      await storeCode(code, {
        userId: req.user.id, clientId: v.client.clientId, clientName: v.client.name, redirectUri: v.redirectUri,
        challenge: v.challenge, resource: v.resource, scopes, requireDeployApproval, days,
      });
      res.set("Cache-Control", "no-store");
      res.json({ redirectTo: buildRedirect(v.redirectUri, { code, state: v.state }) });
    } catch (error) {
      console.error("[oauth] kod oluşturulamadı:", error.message);
      sendRaw(res, 500, { error: "server_error" });
    }
  });

  r.get("/me/oauth-grants", gate, requireAuth, async (req, res) => {
    try {
      res.json({ grants: (await listActiveGrants(req.user.id)).map(publicGrant) });
    } catch (error) {
      console.error("[oauth] bağlantılar alınamadı:", error.message);
      res.status(500).json({ status: "Error", code: "OAUTH_GRANTS_UNAVAILABLE" });
    }
  });

  r.delete("/me/oauth-grants/:id", gate, requireAuth, async (req, res) => {
    if (!uuidOk.test(req.params.id)) return res.status(404).json({ status: "Not found" });
    try {
      if (!(await revokeGrant(req.user.id, req.params.id))) return res.status(404).json({ status: "Not found" });
      res.status(204).end();
    } catch (error) {
      console.error("[oauth] bağlantı iptal edilemedi:", error.message);
      res.status(500).json({ status: "Error", code: "OAUTH_GRANTS_UNAVAILABLE" });
    }
  });

  return r;
}
