import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { makeGrokProfile, manifestCatalogSource, classifyGrokError, resolveError } from "@seam/adapters";
import { pino } from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { DEFAULT_ERROR_RULES } from "../packages/core/src/core/error-resolution-rules.js";
import { buildRecoveryDirective } from "../packages/core/src/core/recovery-directive.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { testSessionRouter } from "./helpers/session-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { fastProviderRetryClock } from "./helpers/provider-retry-clock.js";

// Provider wording and wrapper shape retained; all identities and stack paths are synthetic.
const spendingLimit = "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/?_s=subscription";
import { fileURLToPath } from 'node:url';
import { makeMux } from '@seam/adapters';
import { SessiondServer } from '../packages/bridge/src/sessiond-server.js';
import { SessiondClient } from '../packages/bridge/src/sessiond-client.js';
import { SupervisedSlots } from '../packages/bridge/src/supervised-slots.js';
import { dispatchBridgeRpc } from '../packages/bridge/src/rpc.js';
import { spawnRemoteSlot, DEFAULT_REMOTE_RUNG1_POLICY } from '../packages/core/src/core/remote-spawn.js';
import { setTimeout as realDelay } from 'node:timers/promises';
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(fastProviderRetryClock);
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function fixture(profileId: string, code: number, message: string, status: number, providerMessage: string, mode: "live" | "isolated" = "isolated") {
  const cwd = mkdtempSync(path.join(tmpdir(), "seam-grok-billing-"));
  const store = new SessionStore(path.join(cwd, "test.db"));
  cleanups.push(()=>{store.close();rmSync(cwd,{recursive:true,force:true});});
  const calls = { prompts: 0, news: 0, loads: 0, cancels: 0 };
  const logs: any[] = [], connections: Array<{ close(): void }> = [], streams: PassThrough[] = [];
  const logger = pino({ level: "warn" }, { write(line) { logs.push(JSON.parse(line)); } }) as any;
  const profile = makeGrokProfile({ id: profileId, defaultModel: "fixture-model", cliPath: "/fixture/never-spawned" });
  profile.catalog = manifestCatalogSource({ provider: "fixture", defaultModel: "fixture-model", adapterVersion: 1, applicationMode: "freshSession",
    models: () => [{ modelId: "fixture-model", name: "Fixture" }] });
  profile.sessionManager = { deleteSession: vi.fn(async () => {}) } as any;
  const requests = path.join(cwd, 'provider.ndjson');
  const executable = path.join(cwd, 'synthetic-grok');
  writeFileSync(executable, `#!${process.execPath}
const fs=require('node:fs'),rl=require('node:readline');let count=0;
const log=p=>fs.appendFileSync(process.env.BILLING_REQUESTS,JSON.stringify({pid:process.pid,...p})+'\\n');
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
const configOptions=[{id:'model',name:'Model',type:'select',currentValue:'fixture-model',options:[{value:'fixture-model',name:'Fixture'}]}];
rl.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line),p=r.params??{};log({method:r.method,sessionId:p.sessionId,prompt:p.prompt});let result;
if(r.method==='initialize')result={protocolVersion:1,agentCapabilities:{loadSession:true}};
else if(r.method==='session/new')result={sessionId:'fixture-acp',configOptions};
else if(r.method==='session/load'||r.method==='session/set_config_option')result={configOptions};
else if(r.method==='session/prompt'){count++;if(process.env.BILLING_KIND==='ordinary'&&count>1)result={stopReason:'end_turn'};
else {send({id:r.id,error:JSON.parse(process.env.BILLING_ERROR)});return;}}
else if(r.method==='session/cancel')return;else result={};send({id:r.id,result});});
`, { mode: 0o755 });
  const policy = { ...DEFAULT_REMOTE_RUNG1_POLICY, backoffMsByKind: {
    ...DEFAULT_REMOTE_RUNG1_POLICY.backoffMsByKind, quota_exhausted: [40] } };
  const server = new SessiondServer({ socketPath: path.join(cwd, 'control.sock'), statePath: path.join(cwd, 'slots.json') });
  await server.start(); const client = await SessiondClient.connect(path.join(cwd, 'control.sock'));
  const ws = Object.assign(new EventEmitter(), { readyState: 1, ping() {}, terminate() { this.readyState=3; this.emit('close'); }, send: (_:string) => {} });
  const frames: any[] = [], transportErrors: unknown[] = [];
  const slots = new SupervisedSlots({ client, localCwd: cwd, copilotCmd: '/unused/copilot',
    adapterChildPath: fileURLToPath(new URL('./helpers/adapter-child-source.mjs', import.meta.url)),
    environment: { HOME: cwd, PATH: path.dirname(process.execPath)+':/usr/bin:/bin', NODE_ENV:'test',
      GROK_CLI_PATH: executable, GROK_DEFAULT_MODEL:'fixture-model', GROK_MODELS:'fixture-model', AGY_ENABLED:'false',
      BILLING_REQUESTS: requests, BILLING_KIND: status===429?'ordinary':'spending',
      BILLING_ERROR: JSON.stringify({code,message,data:{http_status:status,message:providerMessage,
        ...(status===429?{errorKind:'quota_exhausted',agentId:'grok',details:providerMessage}:{})}}) },
    onStderr() {}, onFrame(frame) { frames.push(frame); ws.emit('message', Buffer.from(JSON.stringify(frame))); } });
  const mux = makeMux({ id:'billing-native' }); mux.attach(ws as any);
  ws.send = raw => { const frame=JSON.parse(raw); void (async()=>{
    if(frame.type==='data'){await slots.writeInput(frame.slot,frame.data);return;}
    if(frame.type==='kill'){await slots.kill(frame.slot);return;}
    if(frame.type==='rpc'){try{const result=await dispatchBridgeRpc(frame.method,frame.params,frame.agentId,{
      adapters:new Map([['grok',profile]]),cwd,workspaceRoot:cwd,
      configureSlot(slot,config){slots.configure(slot,{...config,rung1Recovery:policy});}});
      ws.emit('message',Buffer.from(JSON.stringify({type:'rpc_reply',id:frame.id,ok:true,result})));}
      catch(e){ws.emit('message',Buffer.from(JSON.stringify({type:'rpc_reply',id:frame.id,ok:false,error:String(e)})));}return;}
    if(frame.type==='cmd'){const x=frame.payload;let payload;
      if(frame.action==='armRung1Recovery')payload=await slots.armRecovery(x.slot,x);
      else if(frame.action==='disarmRung1Recovery')payload=await slots.disarmRecovery(x.slot,x.submissionId);
      else if(frame.action==='ackOutput')payload=await slots.ack(x.slot,x.throughSeq);
      else if(frame.action==='listSlots')payload=await slots.listSlots();
      else throw new Error('unexpected command '+frame.action);
      ws.emit('message',Buffer.from(JSON.stringify({type:'cmd_reply',cmdId:frame.cmdId,payload})));}
  })().catch(e=>transportErrors.push(e)); };
  cleanups.push(async()=>{ws.terminate();client.close();await server.close({terminateChildren:true});});
  const now = new Date().toISOString();
  const record = { id: "discord:author", platform: "discord", channelRef: "author", parentRef: "parent",
    agentId: profile.id, acpSessionId: "original-acp-untouched", repoPath: cwd, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  store.upsertScheduled({ id: "billing-schedule", platform: "discord", channelRef: "author", parentRef: "parent",
    name: "Synthetic billing", promptText: "Synthetic request only", cron: "* * * * *", timezone: "UTC", model: null,
    cwd: null, targetChannel: "output", outputType: "card", sessionMode: mode, catchupSeconds: 0, enabled: true,
    legacyAttachmentCount: 0, createdBy: "fixture", createdUtc: now, updatedUtc: now, lastRunUtc: null, lastStatus: null,
    nextRunUtc: null, pinnedSessionId: null });
  const adapter = { sendPanel: vi.fn(async (channel: any) => ({ channel, id: "panel" })),
    editPanel: vi.fn(async () => {}), sendMessage: vi.fn(async (channel: any) => ({ channel, id: "message" })),
    editMessage: vi.fn(async () => {}), findMessageByNonce: vi.fn(async () => ({ status: "absent" })) };
  let liveRuntime: AgentRuntime | undefined;
  const router = testSessionRouter({
    getOrStartRuntime: async () => {
      if (!liveRuntime) {
        liveRuntime = new AgentRuntime({ profile, logger, bridgeHealth:{sendCmd:(a,p)=>mux.sendCmd(a,p)}, spawnFn: () => spawnRemoteSlot(mux,{agentId:'grok',model:'fixture-model',cwd,mcpServers:[],rung1Recovery:policy}) });
        await liveRuntime.start();
        await liveRuntime.loadSession({ sessionId: record.acpSessionId, cwd });
      }
      return liveRuntime;
    }, permissionOptions: () => ({}), ensureSessionRecord: () => ({ ...record }),
    getProfile: () => profile, listProfiles: () => [profile], resolveProfileForChannel: () => profile,
    assertAgentAllowedForChannel() {}, assertAgentAllowedForRecord() {}, reuseMcpServers: () => [],
    revokeMcpSession() {}, isBusy: () => false,
    describeConfig: () => ({ agent: { value: profile.id }, model: { value: "fixture-model" }, effort: { value: null },
      role: { value: "worker" }, disableThreadPrefix: { value: false },
      cwd: { value: cwd }, location: { value: "local" }, fastMode: { value: false } }) });
  const orch = new Orchestrator({ logger, store, router: router as any, adapter: adapter as any,
    renderer: discordRenderer, modelCatalog: fixtureModelCatalog([profile]),
    config: { DATA_DIR: cwd, REPOS_ROOT: cwd, TURN_TIMEOUT_SECONDS: 15, REPO_EMOJIS: new Map(),
      channelPresets: new Map(), threadPresets: new Map() } as any });
  orch.setBridgeHub({ markSessionBridge() {}, get:()=>({mux}), isBridgeReady:()=>true,
    mcpServersForBridgeSpawn:()=>undefined, rpc:(_l:string,m:string,p:unknown,a:string)=>mux.rpc(m,p,{agentId:a}) } as any);
  cleanups.push(async () => { await liveRuntime?.dispose(); for (const connection of connections) connection.close(); for (const stream of streams) stream.destroy();  });
  return { store, calls, logs, adapter, record, frames, requests, transportErrors, run: () => orch.runScheduledPrompt("billing-schedule") };
}

it.each(['isolated','live'] as const)('delegated retained quota policy stops spending-limit with one native prompt / %s', async mode=>{
  vi.stubEnv('NODE_ENV','test');
  const secret='; student@example.test token=sk-test-diagnostic-canary-1234';
  const h=await fixture('grok',-32603,'Internal error',402,spendingLimit+secret,mode);
  await h.run(); await realDelay(160);
  expect(existsSync(h.requests),JSON.stringify({attempts:h.store.turnAttempts.list('completed'),logs:h.logs,transportErrors:h.transportErrors.map(String)})).toBe(true);
  const rows=readFileSync(h.requests,'utf8').trim().split('\n').map(x=>JSON.parse(x));
  const prompts=rows.filter(x=>x.method==='session/prompt');const attempt=h.store.turnAttempts.list('completed')[0]!;
  console.info('DELEGATED_BILLING',JSON.stringify({mode,nativePrompts:prompts.length,nativePids:[...new Set(prompts.map(x=>x.pid))],submissions:attempt?.submissions?.length,deliveryDone:attempt?.deliveryDone,outcome:attempt?.outcome,phases:h.frames.filter(x=>x.type==='recovery').map(x=>({phase:x.recovery.phase,retry:x.recovery.retry})),transportErrors:h.transportErrors.map(String)}));
  expect(prompts).toHaveLength(1);expect(attempt.submissions).toHaveLength(1);expect(attempt).toMatchObject({state:'completed',deliveryDone:true,promptStarted:true,outcome:{status:'failed',error:expect.stringContaining('You have run out of credits')}});
  const visible=JSON.stringify([attempt.outcome?.error,h.adapter.sendPanel.mock.calls,h.adapter.editPanel.mock.calls,h.adapter.sendMessage.mock.calls]);
  expect(visible).not.toMatch(/student|example|diagnostic-canary/);expect(visible).toContain('personal-team-blocked:spending-limit');
  expect(h.store.get(h.record.id)?.acpSessionId).toBe('original-acp-untouched');
  // Disarm requests the cached terminal report again; delivery still occurs once.
  const terminal=h.frames.filter(x=>x.type==='recovery_result');expect(terminal.length).toBeGreaterThan(0);
  expect(new Set(terminal.map(x=>JSON.stringify(x.recoveryResult))).size).toBe(1);
  expect(terminal[0].recoveryResult).toMatchObject({status:'failed',errorKind:'quota_exhausted',error:expect.stringContaining('You have run out of credits')});
  expect(h.frames.filter(x=>x.type==='recovery').at(-1).recovery).toMatchObject({phase:'exhausted',retry:0});
  expect(h.transportErrors).toEqual([]);
  if(mode==='isolated')expect(h.adapter.sendPanel.mock.calls.filter(([c,p])=>c.id==='output'&&/— failed$/.test((p as any).title))).toHaveLength(1);
  else expect(h.adapter.sendPanel.mock.calls.filter(([c])=>c.id==='author')).toHaveLength(1);
  vi.unstubAllEnvs();
},30_000);

it.each(['isolated','live'] as const)('delegated ordinary quota retains its selected retry and same native session / %s',async mode=>{
  const h=await fixture('grok',-32603,'Ordinary quota exhausted',429,'Ordinary quota exhausted',mode);
  await h.run();await realDelay(160);
  expect(existsSync(h.requests),JSON.stringify({attempts:h.store.turnAttempts.list('completed'),logs:h.logs,transportErrors:h.transportErrors.map(String)})).toBe(true);
  const rows=readFileSync(h.requests,'utf8').trim().split('\n').map(x=>JSON.parse(x));const prompts=rows.filter(x=>x.method==='session/prompt');
  expect(prompts).toHaveLength(2);expect(new Set(prompts.map(x=>x.pid)).size).toBe(1);expect(new Set(prompts.map(x=>x.sessionId)).size).toBe(1);expect(prompts[1].prompt).toEqual([{type:'text',text:'continue'}]);
  expect(h.store.turnAttempts.list('completed')[0]).toMatchObject({state:'completed',deliveryDone:true,outcome:{status:'completed'}});expect(h.store.get(h.record.id)?.acpSessionId).toBe('original-acp-untouched');expect(h.transportErrors).toEqual([]);
},30_000);
