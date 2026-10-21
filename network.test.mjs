import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createNetworkClient } from "./src/network.mjs";
import { runBatch, refreshBalance } from "./src/runner.mjs";
import * as plugin from "./src/plugin.mjs";
import { day } from "./src/common.mjs";
import { fixture, response, cancellation } from "./test-host.mjs";

const postCalls = f => f.calls.filter(call => call.method === "POST");
const savedResult = account => JSON.parse(account.credential.fields.lastResult);
const timeoutBridgeError = () => Object.assign(new Error("The operation was canceled."), { code: "host.cancelled" });

test("网络封装兼容冻结且方法不可枚举的宿主句柄，仅关闭自己的客户端", async () => {
  const calls = [], hostHandle = {};
  Object.defineProperties(hostHandle, {
    handle: { value: "owned-client" },
    request: { value: async function(spec) { assert.equal(this,hostHandle);calls.push(["request",spec]);return response("ok"); } },
    open: { value: async function(spec) { assert.equal(this,hostHandle);calls.push(["open",spec]);return { handle:"source",statusCode:200 }; } },
    close: { value: async function() { assert.equal(this,hostHandle);calls.push(["close"]); } }
  });
  Object.freeze(hostHandle);
  const ctx = { http: { createClient: async options => {calls.push(["create",options]);return hostHandle;},
    close: () => assert.fail("must not close an unrelated source or host factory") },
    delay: () => assert.fail("successful requests need no cancellation probe") };
  const client = await createNetworkClient(ctx,{ route:"pool",subscriptionIds:["manual"] });
  assert.deepEqual(calls[0],["create",{route:"pool",subscriptionIds:["manual"],allowDirectFallback:false}]);
  assert.equal(client.handle,"owned-client");
  assert.equal((await client.request({url:"https://site.example",responseType:"text"})).bodyText,"ok");
  assert.equal((await client.open({url:"https://site.example/stream"})).handle,"source");
  await client.close();
  assert.deepEqual(calls.map(call=>call[0]),["create","request","open","close"]);
});

test("已有账号默认完整代理范围，固定客户端不接受逐请求更换范围或直连回退", async () => {
  const f=fixture(),account=f.seed(),ctx=f.ctx();
  const client=await createNetworkClient(ctx,{route:"pool"});
  await client.request({url:JSON.parse(account.credential.fields.config).baseUrl+"/probe",method:"GET"});
  assert.deepEqual(f.clients[0].options,{route:"pool",subscriptionIds:[],allowDirectFallback:false});
  for(const override of [{subscriptionIds:["manual"]},{route:"direct"},{allowDirectFallback:true},{retry:{maxRetries:1}}])
    await assert.rejects(client.request({url:"https://new.example/probe",...override}),/fixed client/);
  assert.equal(f.calls.length,1);
  await client.close();assert.equal(f.clients[0].closed,true);
});

test("客户端固定创建时的范围，关闭不会影响其他调用的客户端", async () => {
  const f=fixture();f.seed();
  const otherCtx=f.ctx(),other=await createNetworkClient(otherCtx,{route:"direct"});
  const scope=["manual"],ctx=f.ctx(),client=await createNetworkClient(ctx,{route:"pool",subscriptionIds:scope});
  scope.push("subscription-added-later");
  await client.request({url:"https://new.example/probe",method:"GET"});
  assert.deepEqual(f.calls[0].subscriptionIds,["manual"]);
  assert.equal(f.calls[0].allowDirectFallback,false);
  await client.close();
  assert.equal(f.clients[0].closed,false);assert.equal(f.clients[1].closed,true);
  await other.close();
});

test("非取消网络错误原样保留，不额外请求或探测", async () => {
  const transport=Object.assign(new Error("HTTP transport failed."),{code:"host.http_error"});
  let sends=0;
  const ctx={http:{createClient:async()=>({handle:"one",request:async()=>{sends++;throw transport;},open:async()=>{},close:async()=>{}})},
    delay:()=>assert.fail("only host.cancelled should be probed")};
  const client=await createNetworkClient(ctx,{route:"direct"});
  await assert.rejects(client.request({url:"https://site.example"}),error=>error===transport);
  assert.equal(sends,1);
});

test("取消探测遇到宿主故障时保留故障，不将其误标为请求超时", async () => {
  const failure=Object.assign(new Error("bridge unavailable"),{code:"host.invalid_operation"});
  const ctx={http:{createClient:async()=>({handle:"one",request:async()=>{throw timeoutBridgeError();},open:async()=>{},close:async()=>{}})},
    delay:async()=>{throw failure;}};
  const client=await createNetworkClient(ctx,{route:"direct"});
  await assert.rejects(client.request({url:"https://site.example"}),error=>error===failure);
});

test("WAF 预检的 bridge 取消属于单请求超时：账号失败，批次继续且无 POST", async () => {
  const f=fixture({rawHttp:true}),first=f.seed("NewAPI",{baseUrl:"https://first.example"}),second=f.seed("NewAPI",{baseUrl:"https://second.example"});
  f.handler=async spec=>{
    if(spec.url.startsWith("https://first.example"))throw timeoutBridgeError();
    return response({success:true,message:"签到成功"});
  };
  const result=await runBatch(f.ctx(),[first.id,second.id]);
  assert.deepEqual(result.results.map(row=>row.status),["Failed","Success"]);
  assert.match(result.results[0].message,/host\.http_timeout/);
  assert.equal(savedResult(first).status,"Failed");assert.equal(postCalls(f).length,1);
  assert.ok(postCalls(f)[0].url.startsWith("https://second.example"));
  assert.equal(f.logs.length,2);assert.ok(f.clients.every(client=>client.closed));
});

test("缓冲 HTTP 请求的 bridge 超时保留未确认 POST，后续账号继续",async()=>{
  const f=fixture(),first=f.seed("NewAPI",{baseUrl:"https://first.example"}),second=f.seed("NewAPI",{baseUrl:"https://second.example"});
  f.handler=async spec=>{
    if(spec.url.startsWith("https://first.example")){
      throw timeoutBridgeError();
    }
    return response({success:true,message:"签到成功"});
  };
  const ctx=f.ctx(),result=await runBatch(ctx,[first.id,second.id]);
  assert.deepEqual(result.results.map(row=>row.status),["Uncertain","Success"]);
  assert.match(result.results[0].message,/host\.http_timeout/);
  assert.equal(savedResult(first).status,"Uncertain");assert.equal(first.credential.fields.lastSuccessDay,undefined);
  assert.equal(postCalls(f).filter(call=>call.url.startsWith("https://first.example")).length,1);
  assert.equal(second.credential.fields.lastSuccessDay,day());assert.ok(f.clients.every(client=>client.closed));
  const previous=f.calls.length;
  assert.equal((await runBatch(f.ctx(),[first.id])).results[0].status,"Skipped");assert.equal(f.calls.length,previous);
});

test("真实 invocation 取消停止整个批次并保留未确认 POST，宿主最终回收本次客户端", async () => {
  const f=fixture(),first=f.seed("NewAPI",{baseUrl:"https://first.example"}),second=f.seed("NewAPI",{baseUrl:"https://second.example"});
  const unrelatedCtx=f.ctx(),unrelated=await createNetworkClient(unrelatedCtx,{route:"direct"});
  f.handler=async()=>{f.aborted=true;throw cancellation();};
  const ctx=f.ctx();
  await assert.rejects(runBatch(ctx,[first.id,second.id]),{code:"host.cancelled"});
  assert.equal(postCalls(f).length,1);assert.equal(savedResult(first).status,"Uncertain");
  assert.equal(second.credential.fields.lastResult,undefined);assert.equal(f.logs.length,0);
  assert.equal(f.clients[1].closeAttempts,1);assert.equal(f.clients[1].closed,false);
  f.disposeInvocation(ctx);
  assert.equal(f.clients[1].closedByInvocation,true);assert.equal(f.clients[1].closed,true);
  assert.equal(f.clients[0].closed,false);
  f.aborted=false;await unrelated.close();
});

test("余额请求超时保存错误与旧余额，已确认签到和后续账号不受影响", async () => {
  const f=fixture(),first=f.seed("NewAPI",{baseUrl:"https://first.example",queryBalance:true}),second=f.seed("NewAPI",{baseUrl:"https://second.example"});
  const previous={quota:"123",amount:"123",unit:"quota"};
  first.credential.fields.balance=JSON.stringify({state:"Fresh",snapshot:previous,error:null});
  f.handler=async spec=>{
    if(spec.method==="GET"&&spec.url.startsWith("https://first.example"))throw timeoutBridgeError();
    return response({success:true,message:"签到成功"});
  };
  const result=await runBatch(f.ctx(),[first.id,second.id]);
  assert.deepEqual(result.results.map(row=>row.status),["Success","Success"]);
  assert.match(result.results[0].warning,/host\.http_timeout/);
  const balance=JSON.parse(first.credential.fields.balance);
  assert.equal(balance.state,"Stale");assert.deepEqual(balance.snapshot,previous);assert.match(balance.error,/host\.http_timeout/);
  assert.equal(first.credential.fields.lastSuccessDay,day());assert.equal(postCalls(f).length,2);
});

test("独立余额任务的单请求超时返回失败结果而非取消任务", async () => {
  const f=fixture(),account=f.seed();
  f.handler=async()=>{throw timeoutBridgeError();};
  const result=await refreshBalance(f.ctx(),account.id);
  assert.equal(result.results[0].status,"Failed");assert.match(result.results[0].message,/host\.http_timeout/);
  assert.equal(f.calls.length,1);assert.ok(f.clients.every(client=>client.closed));
});

test("令牌写超时仍为 Pending，重复操作 ID 不重发", async () => {
  const f=fixture(),account=f.seed("NewAPI",{route:"pool",subscriptionIds:["manual"]});
  const body={accountId:account.id,operationId:Date.now()+":"+randomUUID(),changes:{name:"一次",unlimited_quota:true}};
  f.handler=async spec=>{
    if(spec.method==="POST")throw timeoutBridgeError();
    return response({success:true,data:{}});
  };
  const first=await plugin.createToken(f.ctx(body));
  assert.equal(first.statusCode,409);assert.equal(first.body.code,"PENDING");assert.equal(first.body.uncertain,true);
  assert.equal((await plugin.createToken(f.ctx(body))).body.code,"PENDING");assert.equal(postCalls(f).length,1);
  assert.ok(f.requests.every(call=>call.route==="pool"&&call.allowDirectFallback===false));
  assert.ok(f.requests.every(call=>JSON.stringify(call.subscriptionIds)==='["manual"]'));
  assert.ok(f.clients.every(client=>client.closed));
});

for(const [label,scope] of [["全部",[]],["仅手动",["manual"]],["指定订阅",["subscription-one"]],
  ["指定订阅和手动",["manual","subscription-one"]]])
test(`${label}范围贯穿 WAF、登录、签到、余额和令牌读写，每次业务复用客户端`, async () => {
  const f=fixture(),account=f.seed("NewAPI",{
    route:"pool",subscriptionIds:scope,authMode:"password",username:"tester",password:"TEST_PASSWORD",
    cookie:"",userId:"",queryBalance:true
  });
  f.handler=async spec=>{
    const url=new URL(spec.url);
    if(url.pathname==="/api/user/login"){
      const login=response({success:true,data:{id:123}});
      login.headers={"set-cookie":["session=LOGIN_SESSION; Path=/; Secure; HttpOnly"]};return login;
    }
    if(url.pathname==="/api/user/checkin")return response({success:true,message:"签到成功"});
    if(url.pathname==="/api/user/self")return response({success:true,data:{quota:500000,used_quota:0}});
    if(url.pathname==="/api/status")return response({success:true,data:{quota_display_type:"TOKENS"}});
    if(url.pathname==="/api/token/"&&spec.method==="GET")
      return response({success:true,data:{items:[],page:1,page_size:20,total:0}});
    if(url.pathname==="/api/token/"&&spec.method==="POST")return response({success:true});
    throw Error("unexpected route in scoped business flow");
  };
  assert.equal((await runBatch(f.ctx(),[account.id])).results[0].status,"Success");
  assert.equal((await plugin.listTokens(f.ctx(undefined,{query:{accountId:account.id}}))).statusCode,200);
  const created=await plugin.createToken(f.ctx({accountId:account.id,operationId:Date.now()+":"+randomUUID(),
    changes:{name:"scoped",unlimited_quota:true}}));
  assert.equal(created.statusCode,200);
  assert.equal(f.clients.length,3);
  assert.ok(f.requests.every(call=>call.route==="pool"&&call.allowDirectFallback===false&&call.retry===undefined));
  assert.ok(f.requests.every(call=>JSON.stringify(call.subscriptionIds)===JSON.stringify(scope)));
  assert.ok(f.clients.every(client=>client.closed&&JSON.stringify(client.options.subscriptionIds)===JSON.stringify(scope)));
  const checkinRequests=f.requests.filter(call=>call.client===f.clients[0].handle);
  assert.equal(checkinRequests.filter(call=>call.url.endsWith("/api/user/login")).length,1);
  assert.equal(checkinRequests.filter(call=>call.url.endsWith("/api/user/checkin")).length,1);
  assert.equal(checkinRequests.filter(call=>call.url.endsWith("/api/user/self")&&call.headers?.["new-api-user"]).length,1);
  assert.equal(checkinRequests.filter(call=>call.url.endsWith("/api/status")).length,1);
  assert.equal(f.probes.length,3);
  assert.equal(f.calls.filter(call=>new URL(call.url).pathname==="/api/token/"&&call.method==="GET").length,1);
  assert.equal(f.calls.filter(call=>new URL(call.url).pathname==="/api/token/"&&call.method==="POST").length,1);
});

test("网络范围不可用时失败且不直连、不发送请求", async () => {
  const f=fixture(),account=f.seed("NewAPI",{route:"pool",subscriptionIds:["manual"]}),ctx=f.ctx();
  let creations=0;
  ctx.http.createClient=async options=>{
    creations++;assert.deepEqual(options,{route:"pool",subscriptionIds:["manual"],allowDirectFallback:false});
    throw Object.assign(new Error("pool unavailable"),{code:"host.proxy_pool_unavailable"});
  };
  const result=await runBatch(ctx,[account.id]);
  assert.equal(result.results[0].status,"Failed");assert.equal(creations,1);assert.equal(f.requests.length,0);
});
