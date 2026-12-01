import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response } from "./test-host.mjs";
import * as plugin from "./src/plugin.mjs";
import { runBatch, runOne, refreshBalance } from "./src/runner.mjs";
import { configFrom, day, networkBinding } from "./src/common.mjs";
import { readAccount, readSession, persistSession } from "./src/accounts.mjs";
import { loginSession, requireSession } from "./src/session.mjs";
import { solveWaf } from "./src/waf.mjs";
import { responseMessage } from "./src/diagnostics.mjs";

const accessToken = "TEST_ONLY.Access-Token_Not-A-Real-Credential";
const uid = "90071992547409931234";
const credentials = {authMode:"password",username:"test-user",password:"TEST_PASSWORD",cookie:"",userId:""};
function bearer(data = {}) {
  return response({success:true,message:"",data:{access_token:accessToken,token_type:"Bearer",
    access_expires_at:Math.floor(Date.now()/1000)+900,
    session:{sid:"test-session",expires_at:Math.floor(Date.now()/1000)+2592000},user:{id:uid},...data}});
}
const encodedKey = Buffer.from("3000176000856006061501533003690027800375").toString("base64")
  .replace(/[a-zA-Z]/g,c=>c===c.toLowerCase()?c.toUpperCase():c.toLowerCase());
const challenge = `<script>var arg1="0123456789abcdef0123456789abcdef01234567";
var N=["${encodedKey}"];var m=[${Array.from({length:40},(_,i)=>i+1)}];document.cookie="acw_sc__v2=";</script>`;
const wafCookie = solveWaf(challenge);

for (const route of ["direct","pool"]) test(`New API ${route} 新版登录后携带 Bearer 签到，WAF 与网络范围贯穿余额和令牌`,async()=>{
  const f=fixture({rawHttp:true}),a=f.seed("NewAPI",{...credentials,route,subscriptionIds:["manual"],queryBalance:true});
  const probes=new Map();
  assert.match(wafCookie,/^acw_sc__v2=[0-9a-f]{40}$/);
  f.handler=async spec=>{
    const path=new URL(spec.url).pathname;
    if(path==="/api/user/self"&&!spec.headers["new-api-user"]){
      assert.equal(spec.headers.authorization,undefined);
      const count=probes.get(spec.client)||0;probes.set(spec.client,count+1);
      assert.equal(spec.headers.cookie,count===0?undefined:wafCookie);
      return count===0?response(challenge,403):response({success:false,message:"未登录"},401);
    }
    if(path==="/api/user/login"){
      assert.equal(spec.headers.authorization,undefined);assert.equal(spec.headers.cookie,wafCookie);
      assert.deepEqual(spec.body,{username:credentials.username,password:credentials.password});
      return bearer();
    }
    if(path==="/api/status"){
      assert.equal(spec.headers.authorization,undefined);assert.equal(spec.headers["new-api-user"],undefined);
      assert.equal(spec.headers.cookie,wafCookie);
      return response({success:true,data:{quota_display_type:"USD",quota_per_unit:500000}});
    }
    assert.equal(spec.headers.authorization,"Bearer "+accessToken);
    assert.equal(spec.headers["new-api-user"],uid);assert.equal(spec.headers.cookie,wafCookie);
    if(path==="/api/user/checkin"){
      assert.equal(spec.method,"POST");assert.equal(spec.body,undefined);
      assert.equal(a.credential.fields.lastSuccessDay,undefined,"登录响应不能先写签到成功");
      return response({success:true,message:""});
    }
    if(path==="/api/user/self")return response({success:true,data:{quota:500000,used_quota:0}});
    if(path==="/api/token/")return response({success:true,data:spec.method==="GET"?{items:[],page:1,total:0}:undefined});
    throw Error("Unexpected test endpoint: "+path);
  };
  const result=await runBatch(f.ctx(undefined,{job:{id:"test-job"}}),[a.id]);
  assert.equal(result.results[0].status,"Success");assert.equal(a.credential.fields.lastSuccessDay,day());
  assert.deepEqual(f.requests.map(s=>[s.method,new URL(s.url).pathname]),[
    ["GET","/api/user/self"],["GET","/api/user/self"],["POST","/api/user/login"],
    ["POST","/api/user/checkin"],["GET","/api/user/self"],["GET","/api/status"]
  ]);
  assert.equal(new Set(f.requests.map(r=>r.client)).size,1);
  assert.equal(JSON.parse(a.credential.fields.balance).snapshot.amount,"1");
  const stored=readSession(f.ctx(),await readAccount(f.ctx(),a.id),"/api/token/");
  assert.equal(stored.accessToken,accessToken);assert.equal(stored.userId,uid);
  assert.equal((await refreshBalance(f.ctx(),a.id)).results[0].status,"Success");
  assert.equal((await plugin.listTokens(f.ctx(undefined,{query:{accountId:a.id}}))).statusCode,200);
  const issued=await plugin.issueTokenOperation(f.ctx({accountId:a.id}));
  const created=await plugin.createToken(f.ctx({accountId:a.id,operationId:issued.body.operationId,changes:{name:"test",unlimited_quota:true}}));
  assert.equal(created.statusCode,200,JSON.stringify(created.body));
  assert.equal(f.requests.filter(s=>s.url.endsWith("/api/user/login")).length,1);
  assert.equal(f.requests.filter(s=>s.url.endsWith("/api/user/checkin")).length,1);
  assert.ok(f.clients.every(c=>c.closed&&c.options.route===route&&c.options.allowDirectFallback===false));
  assert.ok(f.clients.every(c=>JSON.stringify(c.options.subscriptionIds)==='["manual"]'));
  assert.ok(f.requests.every(r=>r.followRedirects===false&&r.allowDirectFallback===false));
  const listed=(await plugin.listAccounts(f.ctx())).body;
  assert.ok(!JSON.stringify([result,f.logs,f.progress,listed,a.credential.fields.lastResult,a.credential.fields.config]).includes(accessToken));
});

test("登录未明确确认已签到时仍必须执行 checkin，签到失败不能标成成功",async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async spec=>spec.url.endsWith("/api/user/login")?bearer({checked_in:false}):response({success:false,message:"签到功能未启用"});
  const result=await runOne(f.ctx(),a.id);
  assert.equal(result.status,"Failed");assert.equal(a.credential.fields.lastSuccessDay,undefined);
  assert.deepEqual(f.calls.map(r=>new URL(r.url).pathname),["/api/user/login","/api/user/checkin"]);
});

for (const access_token of [null, "", undefined]) test(`空 access_token ${String(access_token)} 回退 Cookie，会话仍用于通用签到`,async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async spec=>{
    if(spec.url.endsWith("/api/user/login")){
      const reply=response({success:true,data:{id:uid,access_token,checked_in:false}});
      reply.headers={"set-cookie":["session=COOKIE_LOGIN_TEST; Path=/"]};return reply;
    }
    assert.ok(spec.url.endsWith("/api/user/checkin"));
    assert.equal(spec.headers.cookie,"session=COOKIE_LOGIN_TEST");assert.equal(spec.headers.authorization,undefined);
    return response({success:true});
  };
  assert.equal((await runOne(f.ctx(),a.id)).status,"Success");
  assert.equal(f.calls.length,2);assert.equal(a.credential.fields.lastSuccessDay,day());
});

for (const field of ["checked_in","check_in"]) for (const withCookie of [false,true])
  test(`登录 ${field}=true 且 access_token=null 确认已签到，Cookie ${withCookie} 不影响成功`,async()=>{
    const f=fixture(),a=f.seed("NewAPI",{...credentials,queryBalance:true,baseUrl:"https://generic.example"});
    a.credential.fields.balance=JSON.stringify({state:"Fresh",snapshot:{amount:"25",unit:"USD",quota:"12500000"}});
    f.handler=async spec=>{
      if(spec.url.endsWith("/api/user/login")){
        const reply=response({success:true,message:"",data:{id:uid,access_token:null,[field]:true,quota:0}});
        if(withCookie)reply.headers={"set-cookie":["session=CONFIRMED_TEST; Path=/api/user/self"]};
        return reply;
      }
      assert.equal(spec.method,"GET","已签到不得发送第二次 POST");
      if(spec.url.endsWith("/api/status"))return response({success:true,data:{quota_display_type:"USD",quota_per_unit:500000}});
      assert.equal(spec.headers.cookie,"session=CONFIRMED_TEST");
      return response({success:true,data:{quota:12500000}});
    };
    const result=await runBatch(f.ctx(),[a.id]);
    assert.equal(result.results[0].status,"Already");assert.equal(result.summary.Already,1);
    assert.equal(a.credential.fields.lastSuccessDay,day());assert.equal(JSON.parse(a.credential.fields.lastResult).status,"Already");
    assert.equal(JSON.parse(a.credential.fields.balance).snapshot.amount,"25","登录 DTO 的零额度不能覆盖余额");
    assert.equal(JSON.parse(a.credential.fields.balance).state,withCookie?"Fresh":"Stale");
    assert.equal(f.calls.filter(r=>r.method==="POST").length,1);
    const count=f.requests.length;assert.equal((await runOne(f.ctx(),a.id)).status,"Skipped");assert.equal(f.requests.length,count);
    assert.equal((await plugin.listAccounts(f.ctx())).body.accounts[0].lastResult.status,"Already");
    assert.doesNotMatch(JSON.stringify([result,f.logs,a.credential.fields.lastResult]),/CONFIRMED_TEST/);
  });

test("Bearer 登录明确确认已签到时保存会话，但不重复调用签到接口",async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async spec=>{assert.ok(spec.url.endsWith("/api/user/login"));return bearer({checked_in:true});};
  assert.equal((await runOne(f.ctx(),a.id)).status,"Already");assert.equal(f.calls.length,1);
  assert.equal(readSession(f.ctx(),await readAccount(f.ctx(),a.id)).accessToken,accessToken);
  assert.equal(a.credential.fields.lastSuccessDay,day());
});

for (const checked_in of [false,"true",1,null,undefined]) test(`登录 checked_in=${String(checked_in)} 不冒充已签到`,async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async spec=>spec.url.endsWith("/api/user/login")?bearer({checked_in}):response({success:false,message:"checkin rejected"});
  assert.equal((await runOne(f.ctx(),a.id)).status,"Failed");assert.equal(f.calls.length,2);
  assert.equal(a.credential.fields.lastSuccessDay,undefined);
});

for (const [label,reply,status] of [
  ["业务失败",response({success:false,data:{checked_in:true}}),"Failed"],
  ["业务错误",response({success:true,error:"denied",data:{checked_in:true}}),"Failed"],
  ["HTTP 错误",response({success:true,data:{checked_in:true}},500),"Uncertain"],
  ["二次验证",response({success:true,data:{checked_in:true,require_2fa:true}}),"Challenge"]
]) test(`登录${label}不能因 checked_in=true 记录成功`,async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);f.handler=async()=>reply;
  assert.equal((await runOne(f.ctx(),a.id)).status,status);assert.equal(f.calls.length,1);
  assert.equal(a.credential.fields.lastSuccessDay,undefined);
});

test("登录已确认后，会话保存冲突不能抹掉成功记录或重发 POST",async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async()=>bearer({checked_in:true});
  f.casHook=async(_,__,credential)=>{if(credential.fields.balanceSession)a.version++;};
  const result=await runOne(f.ctx(),a.id);
  assert.equal(result.status,"Already");assert.match(result.warning,/并发冲突/);
  assert.equal(a.credential.fields.lastSuccessDay,day());assert.equal(f.calls.length,1);
});

test("Bearer 登录后的签到超时保留未确认，重复运行不重放登录或签到",async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async spec=>{
    if(spec.url.endsWith("/api/user/login"))return bearer();
    throw Object.assign(Error("request timeout"),{code:"host.cancelled"});
  };
  assert.equal((await runOne(f.ctx(),a.id)).status,"Uncertain");
  assert.equal((await runOne(f.ctx(),a.id)).status,"Skipped");assert.equal(f.calls.length,2);
  assert.equal(JSON.parse(a.credential.fields.lastResult).status,"Uncertain");
  assert.equal(readSession(f.ctx(),await readAccount(f.ctx(),a.id)).accessToken,accessToken);
});

test("Bearer 会话使用 access_expires_at，而非更长的 session 有效期",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.parse("2026-11-30T02:10:00Z")});
  const f=fixture(),a=f.seed("NewAPI",credentials),record=await readAccount(f.ctx(),a.id);
  const saved=loginSession(record.config,bearer());
  assert.equal(saved.expiresAt,Date.now()+900000);
  await persistSession(f.ctx(),record,saved);
  t.mock.timers.tick(900000);
  const tokens=await plugin.listTokens(f.ctx(undefined,{query:{accountId:a.id}}));
  assert.equal(tokens.statusCode,401);assert.match(tokens.body.error,/已过期/);
  assert.equal((await refreshBalance(f.ctx(),a.id)).results[0].status,"Failed");
  assert.equal(f.requests.length,0);assert.equal(a.credential.fields.balanceSession,undefined);
});

test("Bearer User ID 精确保留嵌套大整数，Cookie 登录也兼容 data.user.id",()=>{
  const config={baseUrl:"https://new.example"};
  const reply=response(`{"success":true,"data":{"access_token":"${accessToken}","token_type":"Bearer","user":{"id":${uid}}}}`);
  assert.equal(loginSession(config,reply).userId,uid);
  const cookie=response({success:true,data:{user:{id:uid}}});cookie.headers={"set-cookie":["session=TEST; Path=/"]};
  assert.equal(loginSession(config,cookie).cookie,"session=TEST");
});

for (const [label,data] of [
  ["缺少用户",{user:{}}],["非法令牌",{access_token:"test\r\nX-Injected: yes"}],
  ["未知认证类型",{token_type:"Basic"}],["过期令牌",{access_expires_at:1}],
  ["非法有效期",{access_expires_at:"not-a-date"}]
]) test(`Bearer 登录${label}时不发送签到，也不泄露响应令牌`,async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async()=>bearer(data);
  const result=await runBatch(f.ctx(),[a.id]);
  assert.equal(result.results[0].status,"Failed");assert.equal(f.calls.length,1);
  assert.equal(a.credential.fields.lastSuccessDay,undefined);assert.equal(a.credential.fields.balanceSession,undefined);
  assert.ok(!JSON.stringify([result,f.logs,a.credential.fields.lastResult]).includes(accessToken));
  assert.match(result.results[0].message,/已隐藏/);
});

test("需要二次验证时不发送签到；返回的 access/refresh token 均不写任务结果",async()=>{
  const f=fixture(),a=f.seed("NewAPI",credentials);
  f.handler=async()=>bearer({require_2fa:true,refresh_token:"TEST_REFRESH_ONLY"});
  const result=await runBatch(f.ctx(),[a.id]);
  assert.equal(result.results[0].status,"Challenge");assert.equal(f.calls.length,1);
  assert.doesNotMatch(JSON.stringify([result,f.logs,f.progress,a.credential.fields.lastResult]),/TEST_ONLY|TEST_REFRESH_ONLY/);
  assert.equal(responseMessage(response('{"access_token":"TEST_UNFINISHED')), '{"access_token":"[已隐藏]');
});

for (const type of ["AnyRouter","AgentRouter"]) test(`${type} 旧账号规范化为 New API，保留认证、成功记录和已绑定 Cookie 会话`,async()=>{
  const f=fixture(),a=f.seed(type,{...credentials,route:"pool",subscriptionIds:["manual"]}),ctx=f.ctx();
  const record=await readAccount(ctx,a.id),config=record.config;
  assert.equal(config.siteType,"NewAPI");assert.equal(config.authMode,"password");
  assert.equal(config.baseUrl,type==="AnyRouter"?"https://anyrouter.top":"https://agentrouter.org");
  const parts=[type,config.baseUrl,config.userId,config.username,config.cookie,config.password];
  if(type!=="AgentRouter")parts.push("password");
  const binding=ctx.crypto.sha256(JSON.stringify([ctx.crypto.sha256(JSON.stringify(parts)),...networkBinding(config)]));
  a.credential.fields.balanceSession=JSON.stringify({identity:binding,cookie:"session=LEGACY_TEST",userId:uid,expiresAt:null,cookiePath:"/"});
  a.credential.fields.lastSuccessDay=day();
  assert.equal(readSession(ctx,await readAccount(ctx,a.id)).cookie,"session=LEGACY_TEST");
  const saved=await plugin.saveAccount(f.ctx({id:a.id,version:String(a.version),label:"通用账号"}));
  assert.equal(saved.statusCode,200);assert.equal(saved.body.account.siteType,"NewAPI");
  assert.equal(JSON.parse(a.credential.fields.config).siteType,"NewAPI");
  assert.equal(a.credential.fields.lastSuccessDay,day());
  assert.equal(readSession(ctx,await readAccount(ctx,a.id)).cookie,"session=LEGACY_TEST");
  assert.equal(f.requests.length,0);
});

test("保存旧 AnyRouter 成功记录时保留确认日期，不迁移成永久未确认",async()=>{
  const f=fixture(),a=f.seed("AnyRouter");
  a.credential.fields.lastResult=JSON.stringify({status:"Uncertain",httpStatus:200,message:'{"success":true,"message":""}',
    startedAt:new Date(Date.now()-2000).toISOString(),finishedAt:new Date(Date.now()-1000).toISOString()});
  const out=await plugin.saveAccount(f.ctx({id:a.id,version:"1",label:"已迁移"}));
  assert.equal(out.statusCode,200);assert.equal(out.body.account.lastResult.status,"Success");
  assert.equal(out.body.account.lastSuccessDay,day());assert.equal(out.body.account.siteType,"NewAPI");
});

test("新账号仍需要显式地址，未知站点类型与非法 Bearer 会话被拒绝",()=>{
  const ctx=fixture().ctx();
  assert.throws(()=>configFrom(ctx,{cookie:"session=X",userId:"1"}),/站点地址/);
  assert.throws(()=>configFrom(ctx,{siteType:"Unknown",baseUrl:"https://new.example",cookie:"session=X",userId:"1"}),/NewAPI/);
  assert.throws(()=>requireSession({accessToken:"x y",userId:"1",expiresAt:null}),/有效登录会话/);
});
