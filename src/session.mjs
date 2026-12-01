import { InputError } from "./common.mjs";
import { exactJson } from "./json.mjs";

const validUserId = value => typeof value === "string" && /^[1-9]\d{0,39}$/.test(value);
const validToken = value => typeof value === "string" && value.length <= 16384 && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
const sessionCookie = value => typeof value === "string" && value.length <= 16384 &&
  /^session=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(value);

export function loginSession(config, response) {
  const json = exactJson(response.bodyText), data = json?.data;
  if (response.statusCode < 200 || response.statusCode >= 300 || json?.success !== true ||
      json.error != null && json.error !== false || !data || typeof data !== "object" || Array.isArray(data))
    throw new InputError(502, "登录未成功，未发送签到请求");
  const userId = data.user?.id ?? data.id;
  if (!validUserId(userId)) throw new InputError(502, "登录响应缺少有效 User ID，未发送签到请求");
  if (data.access_token != null && data.access_token !== "") {
    if (!validToken(data.access_token) || data.token_type !== undefined &&
        (typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer"))
      throw new InputError(502, "登录响应中的 Bearer 令牌无效，未发送签到请求");
    let expiresAt = null;
    if (data.access_expires_at !== undefined) {
      const seconds = Number(data.access_expires_at);
      if (!/^\d+$/.test(data.access_expires_at) || !Number.isSafeInteger(seconds) ||
          !Number.isSafeInteger(seconds * 1000) || seconds * 1000 <= Date.now())
        throw new InputError(502, "登录响应中的 Bearer 令牌已过期或有效期无效");
      expiresAt = seconds * 1000;
    }
    // Bearer authentication does not depend on a legacy session Cookie's path.
    return { accessToken: data.access_token, userId, expiresAt };
  }

  const hostname = config.baseUrl.split("/")[2].split(":")[0].toLowerCase();
  const pathStart = config.baseUrl.indexOf("/", 8);
  const path = (pathStart < 0 ? "" : config.baseUrl.slice(pathStart)) + "/api/user/self";
  const cookies = response.headers?.["set-cookie"];
  if (!Array.isArray(cookies)) throw new InputError(502, "登录响应未提供 session Cookie 或 Bearer 令牌，未发送签到请求");
  const sessions = [], now = Date.now();
  for (const line of cookies) {
    if (typeof line !== "string" || line.length > 16384 || /[\u0000-\u001f\u007f]/.test(line)) continue;
    const parts = line.split(";").map(s => s.trim()), pair = parts.shift();
    if (!sessionCookie(pair)) continue;
    let valid = true, expiresAt = null, maxAge = null;
    let cookiePath = path.slice(0, path.lastIndexOf("/"));
    const seen = new Set();
    for (const attribute of parts) {
      const at = attribute.indexOf("="), name = (at < 0 ? attribute : attribute.slice(0, at)).toLowerCase();
      const value = at < 0 ? "" : attribute.slice(at + 1);
      if (["domain", "path", "max-age", "expires"].includes(name)) {
        if (seen.has(name)) valid = false;
        seen.add(name);
      }
      if (name === "domain" && value.replace(/^\./, "").toLowerCase() !== hostname) valid = false;
      if (name === "path") {
        if (!value.startsWith("/") || !(path === value || path.startsWith(value.endsWith("/") ? value : value + "/"))) valid = false;
        cookiePath = value;
      }
      if (name === "max-age") {
        maxAge = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(maxAge) || maxAge <= 0 ||
            !Number.isSafeInteger(now + maxAge * 1000)) valid = false;
      }
      if (name === "expires") {
        expiresAt = Date.parse(value);
        if (!Number.isFinite(expiresAt)) valid = false;
      }
    }
    if (maxAge !== null) expiresAt = now + maxAge * 1000;
    if (expiresAt !== null && expiresAt <= now) valid = false;
    if (valid) sessions.push({ cookie: pair, userId, expiresAt, cookiePath });
  }
  if (sessions.length !== 1) throw new InputError(502, "未找到唯一有效的 session Cookie，未发送签到请求");
  return sessions[0];
}

export function requireSession(session, requestPath = null) {
  if (!session || !validUserId(session.userId) ||
      !(session.expiresAt === null || Number.isSafeInteger(session.expiresAt)) ||
      (session.accessToken !== undefined ? !validToken(session.accessToken) : !sessionCookie(session.cookie)))
    throw new InputError(401, "缺少有效登录会话，请先登录并签到");
  if (session.expiresAt !== null && session.expiresAt <= Date.now())
    throw new InputError(401, "登录会话已过期，请先登录并签到");
  if (session.accessToken === undefined && requestPath !== null) {
    const scope = session.cookiePath;
    if (typeof scope !== "string" || !scope.startsWith("/") ||
        !(requestPath === scope || requestPath.startsWith(scope.endsWith("/") ? scope : scope + "/")))
      throw new InputError(401, "会话缺少此接口的路径作用域，请在下次正常登录签到后重试");
  }
  return session;
}

export function authHeaders(auth) {
  return {
    ...(auth.accessToken ? { authorization: "Bearer " + auth.accessToken } : { cookie: auth.cookie }),
    "new-api-user": auth.userId
  };
}
