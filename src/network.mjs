/** @param {import("./common.mjs").Context} ctx
 * @returns {Promise<import("../sdk/index").HttpClientHandle>} */
export async function createNetworkClient(ctx, config) {
  const client = await ctx.http.createClient({
    route: config.route,
    subscriptionIds: config.subscriptionIds ?? [],
    allowDirectFallback: false
  });
  const request = /** @type {typeof client.request} */ (async spec => {
    try {
      return await client.request(spec);
    } catch (error) {
      if (error?.code !== "host.cancelled") throw error;
      // Host API 1 projects both request timeouts and invocation cancellation as
      // host.cancelled. A fresh bridge call distinguishes their token scopes.
      // A cancelled invocation rejects this probe too and must keep propagating.
      await ctx.delay(0);
      throw Object.assign(new Error("HTTP 请求超时或传输中断，未自动重试"), { code: "host.http_timeout" });
    }
  });
  // Host handles are frozen; forward methods explicitly without relying on
  // their enumerability or changing their receiver.
  return {
    handle: client.handle,
    request,
    open: spec => client.open(spec),
    close: () => client.close()
  };
}
