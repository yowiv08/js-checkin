import { InputError, cancelled, errorMessage, passwordAuth } from "./common.mjs";
import { interpret, requestFor } from "./adapters.mjs";
import { wafHeaders } from "./waf.mjs";
import { responseMessage } from "./diagnostics.mjs";
import { currencyFor } from "./token-values.mjs";
import { exactJson } from "./json.mjs";
import { requireSession, authHeaders } from "./session.mjs";
export { exactJson } from "./json.mjs";
export { loginSession } from "./session.mjs";

const integer = value => typeof value === "string" && /^-?(?:0|[1-9]\d{0,79})$/.test(value);
function business(response) {
  let json;
  try { json = exactJson(response.bodyText); } catch {  }
  if (response.statusCode >= 200 && response.statusCode < 300 && json?.success === true && json.data && !Array.isArray(json.data) && typeof json.data === "object") return json.data;
  const result = interpret(response);
  throw new InputError(502, responseMessage(response) || result.message);
}
/** @returns {import("../sdk/index").HttpRequest & {responseType:"text"}} */
function getSpec(config, path, session) {
  const { route, body, ...spec } = requestFor(config);
  return { ...spec, method: "GET", url: config.baseUrl + path,
    headers: wafHeaders(config, session
      ? { accept:"application/json",origin:spec.headers.origin,referer:config.baseUrl+"/",...authHeaders(session) }
      : {accept:"application/json",origin:spec.headers.origin,referer:config.baseUrl+"/"}) };
}
/** @param {import("./common.mjs").Context} ctx
 * @param {import("../sdk/index").HttpClientHandle} client */
export async function readBalance(ctx, config, client, login = null) {
  const checkedAt = new Date().toISOString();
  try {
    const session = passwordAuth(config) ? requireSession(login) : config;
    const response = await client.request(getSpec(config,"/api/user/self",session));
    if (passwordAuth(config) && interpret(response).status === "AuthExpired")
      throw new InputError(401,"登录会话已失效，请先登录并签到" +
        (responseMessage(response) ? "\n" + responseMessage(response) : ""));
    const data = business(response);
    if (!integer(data.quota)) throw new InputError(502,responseMessage(response));
    const snapshot = { quota: data.quota, usedQuota: integer(data.used_quota) ? data.used_quota : null,
      amount: data.quota, unit: "quota", source: "/api/user/self", updatedAt: checkedAt, note: "" };
    {
      try {
        const meta = business(await client.request(getSpec(config,"/api/status",null)));
        const kind = meta.quota_display_type ?? (meta.display_in_currency === true ? "USD" : "TOKENS");
        if (kind === "TOKENS" || meta.display_in_currency === false) snapshot.note = "站点以原始 quota 显示";
        else {
          const currency = currencyFor(config,meta);
          if (!currency) throw new InputError(502,"缺少有效额度单位或汇率");
          snapshot.amount = ctx.decimal.multiply(ctx.decimal.divide(data.quota,currency.quotaPerUnit),currency.rate);
          snapshot.unit = currency.unit; snapshot.note = "按站点 /api/status 单位与汇率换算";
        }
      } catch (error) {
        if (cancelled(error)) throw error;
        snapshot.note = errorMessage(error);
      }
    }
    return { snapshot, checkedAt, error: null };
  } catch (error) {
    if (cancelled(error)) throw error;
    return { checkedAt, error: errorMessage(error),
      ...(passwordAuth(config) && error instanceof InputError && error.status === 401 ? {authExpired:true} : {}) };
  }
}
