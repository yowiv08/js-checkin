import { test } from "node:test";
import assert from "node:assert/strict";
import * as plugin from "./src/plugin.mjs";
import { configFrom, day, identity, networkBinding } from "./src/common.mjs";
import { readAccount, readAgentSession, persistAgentSession } from "./src/accounts.mjs";
import { fixture } from "./test-host.mjs";

const base = { baseUrl:"https://new.example", cookie:"session=TEST_ONLY", userId:"12", route:"pool" };
const session = { cookie:"session=SESSION_TEST_ONLY", userId:"12", expiresAt:null, cookiePath:"/" };

test("代理范围默认全部；指定来源按宿主语义规范化，部分编辑保留范围", () => {
  const ctx=fixture().ctx();
  assert.deepEqual(configFrom(ctx,base).subscriptionIds,[]);
  const previous=configFrom(ctx,{...base,subscriptionIds:[" SUB-B ","Manual","sub-a","SUB-A"]});
  assert.deepEqual(previous.subscriptionIds,["manual","sub-a","sub-b"]);
  assert.deepEqual(configFrom(ctx,{enabled:false},previous).subscriptionIds,previous.subscriptionIds);
  assert.deepEqual(configFrom(ctx,{subscriptionIds:[]},previous).subscriptionIds,[]);
  assert.deepEqual(networkBinding({...previous,subscriptionIds:["sub-a"]}),["pool","",["sub-a"]]);
});

test("非法代理范围不能退回全部；保存失败不修改账号或授权 origin", async () => {
  for(const value of [null,"manual",{},[null],[1],[""],["   "],["sub a"],["sub,a"],["sub\u0000a"],["x".repeat(129)],Array(101).fill("sub")]){
    const f=fixture(),account=f.seed("NewAPI",{route:"pool",subscriptionIds:["manual"]});
    const old=account.credential.fields.config;
    const out=await plugin.saveAccount(f.ctx({id:account.id,version:"1",subscriptionIds:value}));
    assert.equal(out.statusCode,400,JSON.stringify(value));
    assert.equal(account.credential.fields.config,old);
    assert.equal(account.version,1);assert.equal(f.requests.length,0);
  }
});

test("代理范围可读取编辑，单独修改开关保留范围和当日签到确认", async () => {
  const f=fixture(),a=f.seed("NewAPI",{route:"pool",subscriptionIds:["SUB-A","manual"]});
  a.credential.fields.lastSuccessDay=day();
  const list=await plugin.listAccounts(f.ctx());
  assert.deepEqual(list.body.accounts[0].subscriptionIds,["manual","sub-a"]);
  const out=await plugin.saveAccount(f.ctx({id:a.id,version:"1",autoCheckIn:false}));
  assert.equal(out.statusCode,200);
  assert.deepEqual(out.body.account.subscriptionIds,["manual","sub-a"]);
  assert.equal(a.credential.fields.lastSuccessDay,day());
});

test("更换有效代理范围清除登录会话，旧执行不能写回跨范围会话", async () => {
  const f=fixture(),a=f.seed("AgentRouter",{route:"pool",subscriptionIds:["sub-a"]}),ctx=f.ctx();
  const record=await readAccount(ctx,a.id);
  await persistAgentSession(ctx,record,session);
  const old=await readAccount(ctx,a.id);
  assert.equal(readAgentSession(ctx,old).cookie,session.cookie);
  const out=await plugin.saveAccount(f.ctx({id:a.id,version:String(a.version),subscriptionIds:["manual"]}));
  assert.equal(out.statusCode,200);
  assert.equal(a.credential.fields.balanceSession,undefined);
  await assert.rejects(persistAgentSession(ctx,old,session),/配置变化/);
  assert.equal(f.requests.length,0);
});

test("范围大小写和顺序变化保留会话；旧默认范围及直连会话无需重新登录", async () => {
  for(const config of [
    {route:"pool",subscriptionIds:["sub-a","manual"]},
    {route:"pool"},
    {route:"direct",subscriptionIds:["sub-a"]}
  ]){
    const f=fixture(),a=f.seed("AgentRouter",config),ctx=f.ctx();
    await persistAgentSession(ctx,await readAccount(ctx,a.id),session);
    const raw=a.credential.fields.balanceSession;
    const scope=config.route==="direct"?["manual"]:config.subscriptionIds?["MANUAL"," sub-a ","SUB-A"]:[];
    const out=await plugin.saveAccount(f.ctx({id:a.id,version:String(a.version),label:"重命名",subscriptionIds:scope}));
    assert.equal(out.statusCode,200);
    assert.equal(a.credential.fields.balanceSession,raw);
    assert.equal(readAgentSession(ctx,await readAccount(ctx,a.id)).cookie,session.cookie);
  }
});

test("已签发令牌操作凭证绑定代理范围，变更后不会请求上游", async () => {
  const f=fixture(),a=f.seed("NewAPI",{route:"pool",subscriptionIds:["sub-a"]});
  const issued=await plugin.issueTokenOperation(f.ctx({accountId:a.id}));
  assert.equal(issued.statusCode,200);
  assert.equal((await plugin.saveAccount(f.ctx({id:a.id,version:"1",subscriptionIds:["manual"]}))).statusCode,200);
  const out=await plugin.createToken(f.ctx({accountId:a.id,operationId:issued.body.operationId,
    changes:{name:"scope test",unlimited_quota:true}}));
  assert.equal(out.statusCode,409);
  assert.match(out.body.error,/配置已变化/);
  assert.equal(f.requests.length,0);
});

test("升级前按旧公式保存的默认代理会话仍可读取", async () => {
  const f=fixture(),a=f.seed("AgentRouter",{route:"pool"}),ctx=f.ctx();
  const record=await readAccount(ctx,a.id);
  a.credential.fields.balanceSession=JSON.stringify({
    ...session,identity:ctx.crypto.sha256(JSON.stringify([identity(ctx,record.config),"pool",""]))
  });
  assert.equal(readAgentSession(ctx,await readAccount(ctx,a.id)).cookie,session.cookie);
});
