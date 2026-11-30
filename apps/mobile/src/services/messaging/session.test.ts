// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openWebMessagingHistory } from "./indexedDbHistory";
import { openSqliteMessagingHistory, type SqliteDriver, type SqliteValue } from "./sqliteHistory";
import type { HumanMessage, MailboxEnvelope, MessagingHistory } from "./history";
import { createMessagingSession, MESSAGING_SEND_DEADLINE_MS, type MessagingRpc } from "./session";
import { emptyConversationHead, emptyConversationRange } from "./headTestDoubles";
import { createSupabaseMessagingSession } from "./supabaseSession";

const exchange=vi.hoisted(()=>({rpc:vi.fn()}));
vi.mock("../supabaseClient",()=>({getSupabase:()=>exchange,getSupabaseBackendUrl:()=>"https://fixture.example",
 fetchSupabaseFunction:vi.fn()}));
vi.mock("./deviceEnrollment",()=>({createDeviceEnrollment:()=>({ready:async()=>undefined})}));
// The wake is fire-and-forget at the transport edge; recording it proves which
// accepted sends ask the recipient's devices to dispatch immediately.
const wake=vi.hoisted(()=>({kick:vi.fn()}));
vi.mock("./chatWake",()=>({kickChatWake:(accountId:string,messageId:string)=>wake.kick(accountId,messageId)}));

const A="00000000-0000-4000-8000-000000000001";
const B="00000000-0000-4000-8000-000000000002";
const DEVICE="00000000-0000-4000-8000-000000000003";
const ID="00000000-0000-4000-8000-000000000004";
const CONV="00000000-0000-4000-8000-000000000005";
const MAIL="00000000-0000-4000-8000-000000000006";
const mailbox=(n:number)=>`00000000-0000-4000-8000-${(500+n).toString(16).padStart(12,"0")}`;
const scope={accountId:A,deviceId:DEVICE};
const message:HumanMessage={id:ID,conversationId:CONV,authorId:A,recipientId:B,body:"I found your bag."};
const handles:MessagingHistory[]=[];
afterEach(()=>{ vi.useRealTimers(); vi.restoreAllMocks(); exchange.rpc.mockReset(); wake.kick.mockReset();
 for(const h of handles.splice(0)) h.close(); });
function serverFor(history: MessagingHistory) {
 let envelope:MailboxEnvelope|null=null;
 let sendFailure:string|null=null; let currentAccount=A; let acknowledged=false;
 const rpc:MessagingRpc=async(input)=>{
  if(input.accountId!==currentAccount) throw new Error("Session changed");
  if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
  if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
  if(input.action==="SEND" && sendFailure) throw new Error(sendFailure);
  if(input.action==="SEND") {
   envelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
   return ID;
  }
  if(input.action==="SYNC") return envelope?[envelope]:[];
  // No server-side state changes in this fixture; the session still syncs first.
  if(input.action==="STATE_SYNC") return [];
  if(input.action==="ACK_CONVERSATION") {
   // A fake server is allowed to discard only after real local storage is readable.
   expect((await history.getMessage(ID))?.server?.eventId).toBe(ID);
   acknowledged=true; envelope=null; return input.args.appliedThrough as number;
  }
  if(input.action==="CREATE") return CONV;
  return null;
 };
 return {rpc,failSend:(message:string)=>{sendFailure=message;}, switchAccount:()=>{currentAccount=B;},
  acked:()=>acknowledged, replaceEnvelope:(value:MailboxEnvelope)=>{envelope=value;}};
}
async function setup() {
 const factory=new IDBFactory();
 const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
 const server=serverFor(history);
 return {history,factory,...server,session:createMessagingSession(scope,history,server.rpc)};
}
/**
 * A server that takes the first SEND and never answers it: the request reached
 * the gateway while the reply that would settle the row was lost. Every later
 * attempt carries the same identity and is answered, and one echo is published.
 */
function stalledExchange() {
 let envelope:MailboxEnvelope|null=null; let stalled=false;
 const sends:string[]=[];
 const rpc:MessagingRpc=async(input)=>{
  if(input.accountId!==A) throw new Error("Session changed");
  if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
  if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
  if(input.action==="STATE_SYNC") return [];
  if(input.action==="SEND"){
   const id=input.args.messageId as string;
   sends.push(id);
   envelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:id,sequence:1,
    message:{...message,id,body:input.args.body as string}}};
   if(!stalled){ stalled=true; return new Promise<never>(()=>undefined); }
   return id;
  }
  if(input.action==="SYNC") return envelope?[envelope]:[];
  if(input.action==="ACK_CONVERSATION"){ envelope=null; return input.args.appliedThrough as number; }
  return null;
 };
 return {rpc,sends};
}
/** Real event-loop turns only: these tests fake the clock, not storage I/O. */
async function settle(ready:()=>boolean) {
 for(let i=0;i<5_000&&!ready();i++) await new Promise<void>((resolve)=>setImmediate(resolve));
 expect(ready()).toBe(true);
}

describe("human messaging session delivery",()=>{
 it("queues durably, sends, persists its authoritative echo, then ACKs",async()=>{
  const f=await setup(); await f.session.start("web");
  expect(await f.session.request(B)).toBe(CONV);
  await f.session.send(message);
  expect(await f.history.listOutbox()).toHaveLength(1);
  await f.session.flush();
  expect(f.acked()).toBe(true);
  expect(await f.history.listOutbox()).toEqual([]);
  expect((await f.history.getMessage(ID))?.body).toBe(message.body);
 });
 it("retains the cooldown across reopen, then retries the same message identity",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  const now=1_000_000;
  vi.setSystemTime(now);
  vi.spyOn(Math,"random").mockReturnValue(0.5);
  const f=await setup(); await f.session.send(message); f.failSend("Offline");
  await expect(f.session.flush()).rejects.toThrow("Offline");
  expect((await f.history.listOutbox())[0]).toMatchObject({status:"FAILED",attempts:1,nextAttemptAt:now+1500});
  await f.session.close();
  const reopened=await openWebMessagingHistory(scope,{indexedDB:f.factory}); handles.push(reopened);
  expect((await reopened.listOutbox())[0]?.messageId).toBe(ID);
  // The durable identity survives and a later session sends the same message.
  const server=serverFor(reopened);
  const retry=createMessagingSession(scope,reopened,server.rpc);
  vi.setSystemTime(now+1499);
  await expect(retry.flush()).rejects.toThrow("Some messages could not send");
  expect(await reopened.claimNextOutgoing()).toBeNull();
  expect(await reopened.claimSubmitted(ID)).toBeNull();
  expect(server.acked()).toBe(false);
  vi.setSystemTime(now+1500);
  await retry.flush();
  expect(server.acked()).toBe(true);
  expect(await reopened.listOutbox()).toEqual([]);
 });
 it("never ACKs a storage failure",async()=>{
  const f=await setup();
  let writable=false;
  const broken:MessagingHistory={...f.history,persistInbound:async(...args)=>{
   if(!writable) throw new Error("disk full");
   return f.history.persistInbound(...args);
  }};
  const session=createMessagingSession(scope,broken,f.rpc);
  await session.send(message);
  await expect(session.flush()).rejects.toThrow("disk full");
  expect(f.acked()).toBe(false);
  writable=true;
  // Retry must fetch the committed server echo despite the still-active lease.
  await session.flush();
  expect(f.acked()).toBe(true); expect(await f.history.listOutbox()).toEqual([]);
 });
 it("rejects a foreign-account envelope before persisting or ACKing",async()=>{
  const f=await setup();
  f.replaceEnvelope({...scope,accountId:B,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}});
  await expect(f.session.sync()).rejects.toThrow();
  expect(await f.history.getMessage(ID)).toBeNull(); expect(f.acked()).toBe(false);
 });
 it("rejects outgoing content attributed to another account",async()=>{
  const f=await setup();
  await expect(f.session.send({...message,authorId:B,recipientId:A})).rejects.toThrow();
  expect(await f.history.listOutbox()).toEqual([]);
 });
 it("the captured server account guard refuses a switched SDK session",async()=>{
  const f=await setup(); await f.session.send(message); f.switchAccount();
  await expect(f.session.flush()).rejects.toThrow("Session changed");
  // The pre-send state sync fails under the switched account, so no send was
  // attempted: the entry must stay retryable rather than be marked failed.
  expect((await f.history.listOutbox())[0]?.status).toBe("QUEUED"); expect(f.acked()).toBe(false);
 });
 it("closed sessions cannot dispatch or ACK",async()=>{
  const f=await setup(); f.session.close();
  await expect(f.session.sync()).rejects.toThrow(/closed/i);
  await expect(f.session.request(B)).rejects.toThrow(/closed/i);
  expect(f.acked()).toBe(false);
 });
 it("carries the reply reference on SEND and keeps it through the echo",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const REPLY="00000000-0000-4000-8000-00000000000a";
  const calls:Array<Record<string,unknown>>=[];
  const envelopes=new Map<string,MailboxEnvelope>();
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="SEND"){
    calls.push(input.args);
    const args=input.args as {messageId:string;body:string;replyToId?:string};
    envelopes.set(args.messageId,{...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:args.messageId,sequence:1,
     message:{id:args.messageId,conversationId:CONV,authorId:A,recipientId:B,body:args.body,
      ...(args.replyToId?{replyToId:args.replyToId}:{})}}});
    return args.messageId;
   }
   if(input.action==="SYNC") return [...envelopes.values()];
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="ACK_CONVERSATION") return input.args.appliedThrough as number;
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.send({...message,replyToId:REPLY});
  await session.flush();
  expect(calls).toEqual([expect.objectContaining({messageId:ID,replyToId:REPLY})]);
  expect((await history.getMessage(ID))?.replyToId).toBe(REPLY);
 });
 it("stops a five-message burst at its first permanent refusal and rebinds only on explicit retry",async()=>{
  const EPOCH_A="a".repeat(64), EPOCH_B="b".repeat(64);
  const ids=[ID,mailbox(4),mailbox(3),mailbox(2),mailbox(1)];
  const sends:string[]=[];
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const boundary=(epoch:string,revision:number)=>({conversationId:CONV,peerId:B,mode:"CONNECTED" as const,
   request:"NONE" as const,requestEpoch:null,ownBlocked:false,ownDeclined:false,ownHidden:false,revision,epoch});
  await history.cacheConversation(boundary(EPOCH_A,1));
  const envelopes=new Map<string,MailboxEnvelope>(); let sequence=0;
  const rpc:MessagingRpc=async(input)=>{
  if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
  if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
     if(input.action==="SEND"){
    const args=input.args as {messageId:string;expectedEpoch?:string;body:string};
    // The server refuses intent composed at a boundary that has since moved.
    sends.push(args.messageId);
    if(args.messageId===ID && args.expectedEpoch!==EPOCH_B) {
     throw Object.assign(new Error("Relationship boundary moved"),{code:"42501"});
    }
    sequence+=1;
    envelopes.set(args.messageId,{...scope,mailboxId:mailbox(sequence),position:sequence,event:{kind:"TEXT",eventId:args.messageId,
     sequence,message:{id:args.messageId,conversationId:CONV,authorId:A,recipientId:B,body:args.body}}});
    return args.messageId;
   }
   if(input.action==="SYNC") return [...envelopes.values()];
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="ACK_CONVERSATION"){
    const through=input.args.appliedThrough as number;
    for(const [id,entry] of envelopes) if((entry.position??0)<=through) envelopes.delete(id);
    return through;
   }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  for(const id of ids) await session.send({...message,id});
  await expect(session.flush()).rejects.toThrow("Relationship boundary moved");
  expect(sends).toEqual([ID]);
  const rows=new Map((await history.listOutbox()).map(row=>[row.messageId,row]));
  expect(rows.get(ID)).toMatchObject({status:"FAILED",attempts:1,parked:true,expectedEpoch:EPOCH_A});
  expect((await history.listMessages(CONV)).map(row=>row.id)).toEqual(ids);
  for(const id of ids.slice(1)) expect(rows.get(id)).toMatchObject({status:"QUEUED",attempts:0,expectedEpoch:EPOCH_A});
  await history.cacheConversation(boundary(EPOCH_B,2));
  await session.flush();
  expect(sends).toEqual(ids);
  expect((await history.listOutbox())[0]).toMatchObject({messageId:ID,attempts:1,parked:true,expectedEpoch:EPOCH_A});
  await session.retryOutgoing(ID);
  expect((await history.listOutbox())[0]).toMatchObject({messageId:ID,status:"QUEUED",attempts:1,expectedEpoch:EPOCH_B});
  await session.flush();
  expect(sends).toEqual([...ids,ID]);
  expect((await history.getMessage(ID))?.server).toMatchObject({eventId:ID});
  expect(await history.listOutbox()).toEqual([]);
 });
 it("settles one state read for one send instead of repeating it at every step",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const actions:string[]=[];
  const OTHER="00000000-0000-4000-8000-00000000001f";
  let statePages=1;
  let envelope:MailboxEnvelope|null=null;
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   // One authorized state event creates the durable cursor every later read
   // would re-ACK; it targets another conversation so it cannot touch this send.
   if(input.action==="STATE_SYNC") return statePages-->0?[{...scope,change:{kind:"CLEAR_FOR_ME",
     eventId:"00000000-0000-4000-8000-00000000000d",sequence:1,conversationId:OTHER,peerId:B,throughSequence:1,
     occurredAt:1}}]:[];
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="SEND") {
    envelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
    return ID;
   }
   if(input.action==="SYNC") return envelope?[envelope]:[];
   if(input.action==="ACK_CONVERSATION") { envelope=null; return input.args.appliedThrough as number; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.syncState();
  expect(await history.getStateCursor()).toMatchObject({sequence:1});
  await session.send(message);
  actions.length=0;
  await session.flush();
  // The ACK the pass owed for its own applied state, one state page and one HEAD
  // in front of the SEND, then the echo page. The ACK acknowledges a cursor
  // already applied, so it runs beside the state page rather than in front of
  // it; the page and head are independent reads issued together. Four state
  // reads would re-ACK the same cursor and re-fetch the same unchanged page for
  // each of those steps.
  expect([...actions.slice(0,3)].sort()).toEqual(["HEAD","STATE_ACK","STATE_SYNC"]);
  expect(actions.filter(action=>action==="STATE_ACK")).toHaveLength(1);
  expect(actions.filter(action=>action==="STATE_SYNC")).toHaveLength(1);
  expect(actions.filter(action=>action==="HEAD")).toHaveLength(1);
  expect(actions.filter(action=>action==="SEND")).toHaveLength(1);
  expect(actions.filter(action=>action==="SYNC")).toHaveLength(1);
  expect(actions.indexOf("SEND")).toBeGreaterThan(actions.indexOf("HEAD"));
  expect(actions.indexOf("SYNC")).toBeGreaterThan(actions.indexOf("SEND"));
  expect(await history.listOutbox()).toEqual([]);
 });
 it("keeps a send durable while offline and delivers it on the next flush",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  let online=true;
  let envelope:MailboxEnvelope|null=null;
  const rpc:MessagingRpc=async(input)=>{
   if(!online) throw new Error("Offline");
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="SEND") {
    envelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
    return ID;
   }
   if(input.action==="SYNC") return envelope?[envelope]:[];
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="ACK_CONVERSATION") { envelope=null; return input.args.appliedThrough as number; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.send(message);
  online=false;
  await expect(session.flush()).rejects.toThrow("Offline");
  // No attempt was admitted, so the row is still exactly the captured intent.
  expect(await history.listOutbox()).toEqual([expect.objectContaining({messageId:ID,status:"QUEUED"})]);
  expect((await history.getMessage(ID))?.server).toBeUndefined();
  online=true;
  await session.flush();
  expect(await history.listOutbox()).toEqual([]);
  expect((await history.getMessage(ID))?.server).toMatchObject({eventId:ID});
 });
 it("sends with the head this device applied and repairs one stale-head refusal",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const actions:string[]=[]; const heads:number[]=[];
  let position=0;
  // The one head the gateway discloses, in the shape findback_chat_head_internal
  // publishes. Advancing a position is a message arriving after our checkpoint.
  const liveHead=()=>({accountId:A,conversationId:CONV,streamId:"fixture-stream",epoch:"fixture-epoch",
   revision:1+position,position,messageHead:position,stateHead:0,serverTime:1_000});
  const identity=(head:Record<string,unknown>)=>JSON.stringify({...head,serverTime:0});
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return liveHead();
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SYNC") return [];
   if(input.action==="SEND"){
    const args=input.args as {messageId:string;expectedHead:Record<string,unknown>};
    heads.push((args.expectedHead as {position:number}).position);
    // The gateway refuses a head that no longer matches the live one, ignoring
    // only the server instant.
    if(identity(args.expectedHead)!==identity(liveHead())) {
     throw Object.assign(new Error("Chat could not sync. Try again."),{code:"40001"});
    }
    return args.messageId;
   }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  // A reconcile applies and commits the head this device then holds.
  await session.reconcileConversation(CONV);
  expect(await history.getConversationCheckpoint(CONV)).toMatchObject({position:0,revision:1});
  // A message arrives after that checkpoint: the cached head is now stale.
  position=1;
  await session.send(message);
  actions.length=0;
  await session.sendNow(CONV,ID);
  // One SEND from the cached head, one HEAD that proves the head moved, one retry.
  // No state read is on that path.
  expect(actions).toEqual(["SEND","HEAD","SEND"]);
  expect(heads).toEqual([0,1]);
  expect((await history.listOutbox())[0]).toMatchObject({messageId:ID,status:"SENDING"});
 });
 it("does not read HEAD or retry immediately on an unclassified submit failure",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(1_000_000);
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const actions:string[]=[]; let refuse=true; const envelopes=new Map<string,MailboxEnvelope>();
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SEND"){
    if(refuse) throw new Error("Chat could not sync. Try again.");
    const args=input.args as {messageId:string;body:string};
    envelopes.set(args.messageId,{...scope,mailboxId:mailbox(1),position:1,event:{kind:"TEXT",eventId:args.messageId,sequence:1,
     message:{id:args.messageId,conversationId:CONV,authorId:A,recipientId:B,body:args.body}}});
    return args.messageId;
   }
   if(input.action==="SYNC") return [...envelopes.values()];
   if(input.action==="ACK_CONVERSATION"){ envelopes.clear(); return input.args.appliedThrough as number; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.reconcileConversation(CONV);
  await session.send(message);
  actions.length=0;
  await expect(session.sendNow(CONV,ID)).rejects.toThrow("Chat could not sync. Try again.");
  expect(actions).toEqual(["SEND"]);
  const failed=(await history.listOutbox())[0];
  expect(failed).toMatchObject({messageId:ID,status:"FAILED",attempts:1,nextAttemptAt:expect.any(Number)});
  refuse=false;
  vi.setSystemTime(failed!.nextAttemptAt!);
  await session.flush();
  expect(await history.listOutbox()).toEqual([]);
  expect((await history.getMessage(ID))?.server).toMatchObject({eventId:ID});
 });
 it("does not let the submit lane overtake an earlier queued row",async()=>{
  const SECOND="00000000-0000-4000-8000-00000000000c";
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const envelopes=new Map<string,MailboxEnvelope>(); let sequence=0;
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SEND"){
    const args=input.args as {messageId:string;body:string};
    sequence+=1;
    envelopes.set(args.messageId,{...scope,mailboxId:mailbox(sequence),position:sequence,event:{kind:"TEXT",eventId:args.messageId,
     sequence,message:{id:args.messageId,conversationId:CONV,authorId:A,recipientId:B,body:args.body}}});
    return args.messageId;
   }
   if(input.action==="SYNC") return [...envelopes.values()];
   if(input.action==="ACK_CONVERSATION"){
    const through=input.args.appliedThrough as number;
    for(const [id,envelope] of envelopes) if((envelope.position??0)<=through){ envelopes.delete(id); break; }
    return through;
   }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.send(message);
  await session.send({...message,id:SECOND,body:"Second"});
  await session.sendNow(CONV,SECOND);
  const rows=async()=>new Map((await history.listOutbox())
   .map((row)=>[row.messageId,{status:row.status,attempts:row.attempts}] as const));
  expect(await rows()).toEqual(new Map([[ID,{status:"QUEUED",attempts:0}],
   [SECOND,{status:"QUEUED",attempts:0}]]));
  await session.flush();
  expect(await rows()).toEqual(new Map());
  expect((await history.getMessage(ID))?.server).toMatchObject({eventId:ID});
  expect((await history.getMessage(SECOND))?.server).toEqual({eventId:SECOND,sequence:2});
 });
 it("reports a submit the lane cannot claim and sends it on the retry, with no inbound wake",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const second=mailbox(9);
  const sends:string[]=[]; const envelopes=new Map<string,MailboxEnvelope>(); let sequence=0;
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SEND"){
    const args=input.args as {messageId:string;body:string};
    sends.push(args.messageId);
    sequence+=1;
    envelopes.set(args.messageId,{...scope,mailboxId:mailbox(sequence),position:sequence,event:{kind:"TEXT",eventId:args.messageId,
     sequence,message:{id:args.messageId,conversationId:CONV,authorId:A,recipientId:B,body:args.body}}});
    return args.messageId;
   }
   // Only this device's own echoes are ever offered. No peer message arrives in
   // this fixture, so nothing here can be the unrelated wake that used to
   // unstick a queued row.
   if(input.action==="SYNC") return [...envelopes.values()];
   if(input.action==="ACK_CONVERSATION"){
    const through=input.args.appliedThrough as number;
    for(const [id,envelope] of envelopes) if((envelope.position??0)<=through){ envelopes.delete(id); break; }
    return through;
   }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.send(message);
  await session.send({...message,id:second,body:"Second"});
  // The first row is leased by a send already in flight, so the second submit is
  // not first in its conversation and the lane refuses it. A refused claim takes
  // no lease: the row is exactly as it was queued, not failed and not leased.
  const held=(await history.claimNextOutgoing())!;
  expect(held.message.id).toBe(ID);
  await expect(session.sendNow(CONV,second)).resolves.toBe("queued");
  const queued=(await history.listOutbox()).find(row=>row.messageId===second)!;
  expect(queued).toMatchObject({messageId:second,status:"QUEUED",attempts:0});
  expect(queued.token).toBeUndefined();
  expect(queued.leaseUntil).toBeUndefined();
  expect(queued.accepted).toBeUndefined();
  // Nothing was sent for it: the row is the retry's to move, in enqueue order.
  expect(sends).toEqual([]);
  // The retry the runtime's scheduler asks for: once the earlier send is
  // accepted, one pass claims the queued row and delivers it exactly once.
  await history.markOutgoingAccepted(held);
  await session.flush();
  expect(sends).toEqual([second]);
  expect(await history.listOutbox()).toEqual([expect.objectContaining({messageId:ID,accepted:true})]);
  expect((await history.getMessage(second))?.server).toEqual({eventId:second,sequence:1});
 });
 it("bounds a stalled send exchange and retries the same identity",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
  vi.setSystemTime(1_000_000);
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const server=stalledExchange();
  const session=createMessagingSession(scope,history,server.rpc);
  await session.send(message);
  // The reply never comes. Nothing else can end the wait: the transport ignores
  // the signal, so only the exchange's own deadline can release the turn.
  const timedOut=expect(session.sendNow(CONV,ID)).rejects.toThrow(/timed out/);
  await settle(()=>server.sends.length===1);
  await vi.advanceTimersByTimeAsync(MESSAGING_SEND_DEADLINE_MS+100);
  await timedOut;
  // The abandoned attempt released its lease: the row is failed and reclaimable
  // after its cooldown, never accepted and never left holding a token.
  const failed=(await history.listOutbox())[0]!;
  expect(failed).toMatchObject({messageId:ID,status:"FAILED",attempts:1});
  expect(failed.token).toBeUndefined();
  expect(failed.accepted).toBeUndefined();
  expect(failed.nextAttemptAt).toBeGreaterThan(Date.now());
  expect(server.sends).toEqual([ID]);
  // The retry reuses the durable identity, so the gateway sees a replay of the
  // attempt it already holds rather than a second message.
  vi.setSystemTime(failed.nextAttemptAt!);
  await session.flush();
  expect(server.sends).toEqual([ID,ID]);
  expect(await history.listOutbox()).toEqual([]);
  expect((await history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
 });
 it("releases the send turn when a stalled exchange is abandoned",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
  vi.setSystemTime(1_000_000);
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const server=stalledExchange();
  const session=createMessagingSession(scope,history,server.rpc);
  const second=mailbox(9);
  await session.send(message);
  await session.send({...message,id:second,body:"Second"});
  const timedOut=expect(session.sendNow(CONV,ID)).rejects.toThrow(/timed out/);
  await settle(()=>server.sends.length===1);
  await vi.advanceTimersByTimeAsync(MESSAGING_SEND_DEADLINE_MS+100);
  await timedOut;
  // The abandoned exchange held the conversation's send turn. If it had kept it,
  // this call would never run: the earlier row is still first and unaccepted, so
  // the refused claim reports the row waiting instead of dispatching it.
  await expect(session.sendNow(CONV,second)).resolves.toBe("queued");
  expect(server.sends).toEqual([ID]);
 });
 /** Another session of the same installation can hold the exclusive turn for the
  * whole budget. Nothing is claimed and nothing is sent, so the pass reports the
  * row as still in flight instead of a send failure the person cannot act on. */
 it("reports a turn that expired while queued as in flight, not as a failure",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
  vi.setSystemTime(1_000_000);
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const sends:string[]=[]; let stateSyncs=0; const inbox=new Map<string,MailboxEnvelope>();
  const rpc:MessagingRpc=async(input)=>{
   if(input.accountId!==A) throw new Error("Session changed");
   if(input.action==="STATE_SYNC"){ stateSyncs+=1; return []; }
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="SEND"){
    const id=input.args.messageId as string; sends.push(id);
    inbox.set(MAIL,{...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:id,sequence:1,
     message:{...message,id,body:input.args.body as string}}});
    return id;
   }
   if(input.action==="SYNC") return [...inbox.values()];
   if(input.action==="ACK_CONVERSATION"){ inbox.clear(); return input.args.appliedThrough as number; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.send(message);
  // The lane key both sessions of one installation share; here the other session
  // is held open for the whole test.
  const key=`findback-messaging-send:${scope.accountId}:${scope.deviceId}`;
  let release!:()=>void; const held=new Promise<void>((resolve)=>{ release=resolve; });
  const holding=navigator.locks.request(key,{mode:"exclusive"},()=>held);
  try{
   for(let i=0;i<50;i++) await new Promise<void>((resolve)=>setImmediate(resolve));
   const flushing=session.flush();
   await settle(()=>stateSyncs===1);
   // The turn is waiting for the lane now: its own budget is the only thing that
   // can end the wait, exactly as in the stalled-exchange tests above.
   for(let i=0;i<20;i++) await new Promise<void>((resolve)=>setImmediate(resolve));
   await vi.advanceTimersByTimeAsync(MESSAGING_SEND_DEADLINE_MS+100);
   // `wrote` reports that this pass had a durable row to move — the row is still
   // QUEUED below — so the shape gained it. The runtime needs that distinction
   // because a settled echo can finish with `sync: null` too.
   await expect(flushing).resolves.toEqual({sync:null,inFlight:true,wrote:true});
  }finally{ release(); await holding; }
  // Nothing was claimed or sent, so the row is exactly as the submit left it.
  expect(sends).toEqual([]);
  expect(await history.listOutbox())
   .toEqual([expect.objectContaining({messageId:ID,status:"QUEUED",attempts:0})]);
  // The row is not stranded: the next pass owns the lane and drains it.
  await session.flush();
  expect(sends).toEqual([ID]);
  expect(await history.listOutbox()).toEqual([]);
 });
 /** A stalled *read* inside the turn, not the SEND: one HEAD the network never
  * answers used to hold the exclusive send turn (and every later send with it)
  * until a reload, because only the SEND carried a deadline. */
 it("bounds an outgoing turn whose head read never answers and keeps the queue",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
  vi.setSystemTime(1_000_000);
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const second=mailbox(8), actions:string[]=[], sends:string[]=[]; let stalled=false;
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="STATE_SYNC"||input.action==="SYNC") return [];
   if(input.action==="HEAD"){
    if(!stalled){ stalled=true; return new Promise<never>(()=>undefined); }
    return emptyConversationHead(A,input.args.conversationId as string);
   }
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="SEND"){ sends.push(input.args.messageId as string); return input.args.messageId; }
   // Both rows are ready plain text at the same boundary, so the pass sends
   // them together; each item is acknowledged in the order it was sent.
   if(input.action==="SEND_BATCH"){
    const items=input.args.messages as Array<{messageId:string}>;
    for(const item of items) sends.push(item.messageId);
    return {outcomes:items.map(item=>({messageId:item.messageId,status:"ACCEPTED"}))};
   }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.send(message);
  await session.send({...message,id:second,body:"Second"});
  const flushing=session.flush();
  await settle(()=>actions.includes("HEAD"));
  await vi.advanceTimersByTimeAsync(MESSAGING_SEND_DEADLINE_MS+100);
  await expect(flushing).rejects.toThrow(/timed out/);
  // The stalled turn failed exactly like a refused send: the row is durable,
  // failed with a bounded retry, and the second row was never touched.
  const [failed,waiting]=await history.listOutbox();
  expect(failed).toMatchObject({messageId:ID,status:"FAILED",attempts:1});
  expect(failed!.nextAttemptAt).toBeGreaterThan(Date.now());
  expect(waiting).toMatchObject({messageId:second,status:"QUEUED"});
  expect(sends).toEqual([]);
  // The turn is free: once the cooldown passes, the queue drains with no reload.
  vi.setSystemTime(failed!.nextAttemptAt!);
  await session.flush();
  expect(sends).toEqual([ID,second]);
  expect((await history.listOutbox()).every(row=>row.accepted)).toBe(true);
 });
 /** A caught-up page must not cost one round trip per row. */
 it("acknowledges a caught-up mailbox page with one conversation cursor, after every row is durable",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const rows=Array.from({length:20},(_,index)=>{
   const id=mailbox(100+index);
   return {...scope,mailboxId:mailbox(index+1),position:index+1,event:{kind:"TEXT" as const,eventId:id,sequence:index+1,
    message:{...message,id,body:`row ${index}`}}};
  });
  let durableAtPage=0,cursors=0,rowCalls=0,appliedThrough=0;
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SYNC") return rows;
   if(input.action==="ACK_CONVERSATION"){
    cursors++;appliedThrough=input.args.appliedThrough as number;
    if(!durableAtPage) durableAtPage=(await history.listMessages(CONV)).length;
    return appliedThrough;
   }
   if(input.action==="ACK"){ rowCalls++;return null; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.sync();
  // Every row was durable before the cursor was raised, and one position settled
  // the page: 20 rows no longer cost 20 ACK exchanges.
  expect(durableAtPage).toBe(20);
  expect(cursors).toBe(1);
  expect(appliedThrough).toBe(20);
  expect(rowCalls).toBe(0);
 });
 /** A settlement that fails ambiguously is retried as the same cursor, never
  * fanned out into one acknowledgement per row. */
 it("retries an ambiguous settlement as the same bulk cursor and never per row",async()=>{
  vi.useFakeTimers({toFake:["Date"]}); vi.setSystemTime(1_000_000);
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const rows=Array.from({length:3},(_,index)=>{
   const id=mailbox(500+index);
   return {...scope,mailboxId:mailbox(600+index),position:index+1,event:{kind:"TEXT" as const,eventId:id,sequence:index+1,
    message:{...message,id,body:`page ${index}`}}};
  });
  let cursors=0,rowCalls=0,fail=true; const cursorsSeen:number[]=[];
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SYNC") return rows;
   if(input.action==="ACK_CONVERSATION"){
    cursors++;cursorsSeen.push(input.args.appliedThrough as number);
    if(fail) throw new Error("Chat could not sync. Try again.");
    return input.args.appliedThrough as number;
   }
   if(input.action==="ACK"){ rowCalls++;return null; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.sync();
  // The failure kept the position queued and backed off; nothing was fanned out.
  expect(cursors).toBe(1);
  expect(rowCalls).toBe(0);
  fail=false;
  vi.setSystemTime(1_000_500);
  await session.sync();
  // The same position is sent again in bulk; a duplicate raise is harmless.
  expect(cursors).toBe(2);
  expect(cursorsSeen).toEqual([3,3]);
  expect(rowCalls).toBe(0);
 });
 /** Every history call and every RPC action land on one timeline, so a test can
  * prove the order of durable turns against the wire instead of timing it. */
 function recorded(inner: MessagingHistory, timeline: string[]): MessagingHistory {
  return new Proxy(inner, {
   get(target, key, receiver) {
    const value: unknown = Reflect.get(target, key, receiver);
    if (typeof value !== "function") return value;
    return (...args: unknown[]) => {
     timeline.push(String(key));
     return (value as (...params: unknown[]) => unknown).apply(target, args);
    };
   },
  });
 }
 it("reads the whole pre-send state as one history turn before SEND",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const timeline:string[]=[];
  const rpc:MessagingRpc=async(input)=>{
   timeline.push(input.action);
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SYNC") return [];
   if(input.action==="SEND") return (input.args as {messageId:string}).messageId;
   return null;
  };
  const session=createMessagingSession(scope,recorded(history,timeline),rpc);
  // A reconcile applies and commits the head this device then holds.
  await session.reconcileConversation(CONV);
  await session.send(message);
  timeline.length=0;
  await session.sendNow(CONV,ID);
  // The claim, the row's visibility and the applied checkpoint are one durable
  // turn. No HEAD is read: the checkpoint this device applied is the expected
  // head, and no other queued row is touched or leased.
  expect(timeline).toEqual(["claimSubmitted","SEND","markOutgoingAccepted"]);
  expect(await history.listOutbox()).toEqual([expect.objectContaining({
   messageId:ID,status:"SENDING",attempts:1,accepted:true})]);
 });
 it("sends with the head this session observed when no checkpoint exists yet",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const actions:string[]=[]; const sentHeads:Record<string,unknown>[]=[];
  // The head is published, but the prefix behind it cannot be read right now.
  // The pass therefore observes a head and commits no checkpoint — the state a
  // submit finds when the person sends while the thread is still opening.
  const observed={accountId:A,conversationId:CONV,streamId:"fixture-stream",epoch:"fixture-epoch",
   revision:1,position:1,messageHead:1,stateHead:0,serverTime:1_000};
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return observed;
   if(input.action==="CONVERSATION_SYNC") throw new Error("Chat could not sync. Try again.");
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SYNC") return [];
   if(input.action==="SEND"){
    const args=input.args as {messageId:string;expectedHead:Record<string,unknown>};
    sentHeads.push(args.expectedHead);
    return args.messageId;
   }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  // A failed prefix leaves the head observed and no checkpoint behind it.
  await expect(session.reconcileConversation(CONV)).rejects.toThrow("Chat could not sync. Try again.");
  expect(await history.getConversationCheckpoint(CONV)).toBeNull();
  await session.send(message);
  actions.length=0;
  await session.sendNow(CONV,ID);
  // One SEND carrying the head this device already read. An observed head is not
  // a checkpoint, but it is the token the gateway compares, so the submit does
  // not pay a HEAD the pass itself just performed.
  expect(actions).toEqual(["SEND"]);
  expect(sentHeads).toEqual([observed]);
  expect((await history.listOutbox())[0]).toMatchObject({messageId:ID,status:"SENDING",accepted:true});
 });
 /**
  * A targeted wake can ask for the head and the page together when this device
  * already applied a prefix: the checkpoint is the cursor, and the server names
  * the target itself. Nothing here supplies a target, and no exchange with a
  * caller-chosen head is involved.
  */
 it("follows a conversation with one exchange and commits the head it returned",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const actions:string[]=[]; const follows:unknown[]=[];
  const start=emptyConversationHead(A,CONV);
  const head={...start,revision:2,position:1,messageHead:1};
  const envelope:MailboxEnvelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return start;
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="CONVERSATION_FOLLOW"){
    follows.push(input.args);
    return {head,afterPosition:0,throughPosition:1,hasMore:false,entries:[
     {kind:"MESSAGE",position:1,sourceId:ID,messageId:ID,publishedAt:900,envelope}]};
   }
   if(input.action==="STATE_SYNC") return [];
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  // The ordinary reconcile applies and commits the empty prefix this device then
  // holds; that position is what a follow is allowed to start from.
  await session.reconcileConversation(CONV);
  expect(await history.getConversationCheckpoint(CONV)).toMatchObject({position:0});
  actions.length=0;
  await session.reconcileConversation(CONV,undefined,false,undefined,true,true);
  // One exchange carried the head and the page. A HEAD or a STATE_SYNC before it
  // would be the serial reads this path removes.
  expect(actions).toEqual(["CONVERSATION_FOLLOW"]);
  expect(follows).toEqual([{conversationId:CONV,afterPosition:0}]);
  expect((await history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
  expect(await history.getConversationCheckpoint(CONV)).toMatchObject({position:1,revision:2});
 });
 it("keeps following while the page reports more remains",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const SECOND=mailbox(2);
  const actions:string[]=[];
  const start=emptyConversationHead(A,CONV);
  // A page is only partial when the server's own cap stops it, so the head has
  // to be more than one page ahead: 102 positions put positions 1..100 in the
  // follow page and leave 101..102 for the ordinary continuation.
  const head={...start,revision:2,position:102,messageHead:102};
  const first:MailboxEnvelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
  const second:MailboxEnvelope={...scope,mailboxId:mailbox(3),position:102,event:{kind:"TEXT",eventId:SECOND,sequence:2,
   message:{...message,id:SECOND,body:"Second"}}};
  // Only two positions carry a body this mailbox can hold; the rest are the
  // honest UNAVAILABLE rows a page over other installations' publications has.
  const row=(position:number)=>{
   const envelope=position===1?first:position===102?second:null;
   if(envelope) return {kind:"MESSAGE",position,sourceId:envelope.event.eventId,messageId:envelope.event.message.id,
    publishedAt:900,envelope};
   const source=`00000000-0000-4000-8000-${(9000+position).toString(16).padStart(12,"0")}`;
   return {kind:"MESSAGE",position,sourceId:source,messageId:source,publishedAt:900,disposition:"UNAVAILABLE"};
  };
  const page=(after:number,through:number)=>Array.from({length:through-after},(_,index)=>row(after+index+1));
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return start;
   if(input.action==="CONVERSATION_SYNC"){
    const after=input.args.afterPosition as number, target=input.args.head as {position:number};
    return {head:target,afterPosition:after,throughPosition:Math.min(target.position,after+100),
     entries:page(after,Math.min(target.position,after+100))};
   }
   if(input.action==="CONVERSATION_FOLLOW") return {head,afterPosition:0,throughPosition:100,hasMore:true,
    entries:page(0,100)};
   if(input.action==="STATE_SYNC") return [];
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.reconcileConversation(CONV);
  actions.length=0;
  await session.reconcileConversation(CONV,undefined,false,undefined,true,true);
  // A partial page is not the end: the same server-named head continues with the
  // ordinary action until the applied position reaches it.
  expect(actions).toEqual(["CONVERSATION_FOLLOW","CONVERSATION_SYNC"]);
  expect((await history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
  expect((await history.getMessage(SECOND))?.server).toEqual({eventId:SECOND,sequence:2});
  expect(await history.getConversationCheckpoint(CONV)).toMatchObject({position:102,revision:2});
 });
 it.each([
  {label:"a page that skips a position",page:(head:unknown)=>({head,afterPosition:0,throughPosition:2,hasMore:false,
   entries:[{kind:"MESSAGE",position:2,sourceId:ID,messageId:ID,publishedAt:900,disposition:"UNAVAILABLE"}]})},
  {label:"a page that claims no more while it is behind the head",page:(head:unknown)=>({head,afterPosition:0,throughPosition:1,hasMore:false,
   entries:[{kind:"MESSAGE",position:1,sourceId:ID,messageId:ID,publishedAt:900,disposition:"UNAVAILABLE"}]})},
 ])("falls back rather than apply $label",async({page})=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const actions:string[]=[];
  const start=emptyConversationHead(A,CONV);
  const head={...start,revision:2,position:2,messageHead:2};
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return start;
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="CONVERSATION_FOLLOW") return page(head);
   if(input.action==="STATE_SYNC") return [];
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.reconcileConversation(CONV);
  actions.length=0;
  await session.reconcileConversation(CONV,undefined,false,undefined,true,true);
  // The follow was attempted first and refused, then the ordinary reads ran
  // unchanged; the head they read is the one this device already applied, so
  // there is no prefix to fetch.
  expect(actions[0]).toBe("CONVERSATION_FOLLOW");
  expect([...actions.slice(1)].sort()).toEqual(["HEAD","STATE_SYNC"]);
  expect(await history.listMessages(CONV)).toEqual([]);
  expect(await history.getConversationCheckpoint(CONV)).toMatchObject({position:0});
 });
 it("does not let a thread read queued behind the lane's turn delay or reorder SEND",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const order:string[]=[];
  let queuedRead:Promise<unknown>=Promise.resolve();
  const lane=new Proxy(history,{
   get(target,key,receiver){
    const value:unknown=Reflect.get(target,key,receiver);
    if(typeof value!=="function") return value;
    if(key!=="claimSubmitted"){
     return (...args:unknown[])=>(value as (...params:unknown[])=>unknown).apply(target,args);
    }
    return async(...args:unknown[])=>{
     const claim=await (value as (...params:unknown[])=>Promise<unknown>).apply(target,args);
     // A reload queues exactly this kind of read behind the finished turn. It
     // must not get in front of the SEND this submit is already making.
     queuedRead=target.listMessages(CONV).then(()=>{order.push("read");});
     return claim;
    };
   },
  });
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SYNC") return [];
   if(input.action==="SEND"){ order.push("SEND"); return (input.args as {messageId:string}).messageId; }
   return null;
  };
  const session=createMessagingSession(scope,lane,rpc);
  await session.reconcileConversation(CONV);
  await session.send(message);
  order.length=0;
  await session.sendNow(CONV,ID);
  await queuedRead;
  // The read finished, but only after the SEND was already on the wire.
  expect(order).toEqual(["SEND","read"]);
  expect((await history.listOutbox())[0]).toMatchObject({messageId:ID,status:"SENDING",accepted:true});
 });
 it("settles a message at server acceptance and leaves its echo authoritative",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const envelope:MailboxEnvelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
  let sent=false, acked=false;
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SEND"){ sent=true; return (input.args as {messageId:string}).messageId; }
   if(input.action==="SYNC") return sent&&!acked?[envelope]:[];
   if(input.action==="ACK_CONVERSATION"){ acked=true; return input.args.appliedThrough as number; }
   return null;
  };
  const session=createMessagingSession(scope,history,rpc);
  await session.reconcileConversation(CONV);
  await session.send(message);
  await session.sendNow(CONV,ID);
  // Acceptance flipped the local row once and invented no server identity: the
  // timestamp and event the echo carries are still the only authority.
  const accepted=(await history.listOutbox())[0];
  expect(accepted).toMatchObject({messageId:ID,status:"SENDING",attempts:1,accepted:true});
  expect(accepted?.accepted).toBe(true);
  expect((await history.getMessage(ID))?.server).toBeUndefined();
  const attempt={message:(await history.getMessage(ID))!,token:accepted!.token!,attempt:accepted!.attempts};
  // Replaying the acceptance is idempotent: same row, same generation.
  expect(await history.markOutgoingAccepted(attempt)).toBe(true);
  expect(await history.listOutbox()).toEqual([accepted]);
  // The authoritative echo removes the entry and stamps the server identity
  // once; a late replay cannot recreate what the server settled.
  await session.sync();
  expect(await history.listOutbox()).toEqual([]);
  expect((await history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
  expect((await history.listMessages(CONV)).filter(row=>row.id===ID)).toHaveLength(1);
  expect(await history.markOutgoingAccepted(attempt)).toBe(false);
 });
 it("recovers one accepted send after a crash before its echo without sending it again",async()=>{
  // Simulated crash window only: close() aborts an in-process session, its
  // IndexedDB handle and any request, and fake-indexeddb is memory-backed. This
  // is not a real process kill, a real gateway or a power-loss durability proof.
  const factory=new IDBFactory();
  let sends=0, acks=0, delivered=0; let envelope:MailboxEnvelope|null=null;
  const sendLog:string[]=[];
  let ackSawDurable=false, ackOutboxRows=-1; let ackHistory:MessagingHistory|null=null;
  const rpc:MessagingRpc=async(input)=>{
   if(input.accountId!==A) throw new Error("Session changed");
   if(input.action==="REGISTER"||input.action==="VIEWS") return [];
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   if(input.action==="SEND"){
    sends+=1;
    // Record every wire attempt before it can be refused or swallowed.
    sendLog.push((input.args as {messageId:string}).messageId);
    if(sends>1) throw new Error("Duplicate SEND");
    envelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
    return ID;
   }
   // The accepted mailbox row is a durable fixture entry, not a freshness- or
   // expiry-bound page: SYNC serves it at any clock, and persistInbound applies
   // no wall-clock freshness check.
   if(input.action==="SYNC"){ if(envelope) delivered+=1; return envelope?[envelope]:[]; }
   if(input.action==="ACK_CONVERSATION"){
    // The fake server may discard only what durable storage already exposes.
    const durable=await ackHistory!.getMessage(ID);
    ackSawDurable=durable?.server?.eventId===ID;
    ackOutboxRows=(await ackHistory!.listOutbox()).length;
    acks+=1; envelope=null; return input.args.appliedThrough as number;
   }
   return null;
  };
  // First session: the production submit path (sendMessagingText: session.send,
  // sendNow) leaves exactly one SEND accepted and exits before any flush/sync.
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const first=createMessagingSession(scope,history,rpc);
  await first.start("web");
  await first.reconcileConversation(CONV);
  await first.send(message);
  await first.sendNow(CONV,ID);
  expect(sends).toBe(1);
  expect(sendLog).toEqual([ID]);
  expect(acks).toBe(0);
  const accepted=(await history.listOutbox())[0];
  expect(accepted).toMatchObject({messageId:ID,status:"SENDING",attempts:1,accepted:true});
  // The exact persisted lease, not a guessed one: recovery must start after it.
  const leaseUntil=accepted?.leaseUntil;
  expect(typeof leaseUntil).toBe("number");
  expect(Number.isSafeInteger(leaseUntil)).toBe(true);
  expect(leaseUntil).toBeGreaterThan(Date.now());
  expect((await history.getMessage(ID))?.server).toBeUndefined();
  await first.close();
  // Reopen the same durable factory/account/installation: acceptance survived,
  // the server identity did not, and no echo was ever applied.
  const reopened=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(reopened);
  ackHistory=reopened;
  const persisted=(await reopened.listOutbox())[0];
  expect(persisted).toMatchObject({messageId:ID,status:"SENDING",attempts:1,accepted:true});
  expect(persisted?.leaseUntil).toBe(leaseUntil);
  expect((await reopened.getMessage(ID))?.server).toBeUndefined();
  // Production recovery equivalent: runtime.ts requestRefresh("full") startup
  // pass: session.start(platform), refreshConversations(), flush() (whose
  // mailbox sync settles the accepted row), then the bounded sync() drain. No
  // active thread is open, so this pass has no separate thread read.
  const recovered=createMessagingSession(scope,reopened,rpc);
  // Fake only Date, past the exact persisted lease: IndexedDB's async events
  // stay real, and the still-live lease can no longer be what blocks a resend.
  // The accepted flag alone must stop the lane. Restored on every path.
  vi.useFakeTimers({toFake:["Date"]});
  try {
   vi.setSystemTime(leaseUntil!+1);
   await recovered.start("web");
   await recovered.refreshConversations();
   // `wrote: true`: the recovered pass entered the outbox and settled the accepted
   // row. The field is the "this pass moved a durable row" signal the runtime now
   // uses in place of the settled-count it cannot trust on its own.
   expect(await recovered.flush()).toEqual({sync:1,inFlight:false,wrote:true});
   for(let page=0;page<10;page++) if(await recovered.sync()<100) break;
  } finally { vi.useRealTimers(); }
  // Wire evidence independent of how a duplicate error would be surfaced: the
  // only SEND the server ever saw is the first session's one attempt.
  expect(sendLog).toEqual([ID]);
  expect(sends).toBe(1);
  expect(acks).toBe(1);
  // The accepted mailbox row was still served once to the pass after the clock
  // moved past the lease, so its fixture persistence has no wall-clock expiry.
  expect(delivered).toBe(1);
  // That one ACK ran only after the committed echo was readable and the durable
  // outbox row was already gone.
  expect(ackSawDurable).toBe(true);
  expect(ackOutboxRows).toBe(0);
  expect(await reopened.listOutbox()).toEqual([]);
  expect(await reopened.listMessages(CONV)).toEqual([expect.objectContaining({
   id:ID,body:message.body,server:{eventId:ID,sequence:1}})]);
 });
 it.each([
  { where:"a second 40001", headFails:false, code:"40001", error:"Conversation changed" },
  { where:"a failed retry", headFails:false, code:"PGRST003", error:"Pool timeout" },
  { where:"a failed HEAD refetch", headFails:true, code:"PGRST003", error:"Pool timeout" },
 ])("uses one fresh HEAD after 40001 and stays parked after $where",async({headFails,code,error})=>{
  const f=await setup();
  const calls:Array<[string,unknown,unknown]>=[];
  let revision=0, sends=0;
  const rpc:MessagingRpc=async({action,args})=>{
   if(action==="HEAD"){
    calls.push([action,++revision,null]);
    if(headFails && revision===2) throw Object.assign(new Error(error),{code});
    return {...emptyConversationHead(A,CONV),revision};
   }
   if(action==="CONVERSATION_SYNC") return emptyConversationRange(args.head);
   if(action==="STATE_SYNC"||action==="SYNC") return [];
   if(action==="SEND"){
    calls.push([action,args.messageId,(args.expectedHead as {revision:number}).revision]);
    if(++sends===1) throw Object.assign(new Error("Conversation changed"),{code:"40001"});
    throw Object.assign(new Error(error),{code});
   }
   return null;
  };
  const session=createMessagingSession(scope,f.history,rpc);
  await session.send(message);
  await expect(session.flush()).rejects.toThrow(error);
  const expected:Array<[string,unknown,unknown]>=[["HEAD",1,null],["SEND",ID,1],["HEAD",2,null]];
  if(!headFails) expected.push(["SEND",ID,2]);
  expect(calls).toEqual(expected);
  expect(await f.history.listOutbox()).toEqual([{messageId:ID,status:"FAILED",attempts:1,parked:true}]);
  await session.close();
  const reopened=await openWebMessagingHistory(scope,{indexedDB:f.factory}); handles.push(reopened);
  const resumed=createMessagingSession(scope,reopened,rpc);
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(Date.now()+120_000);
  expect(await resumed.sendNow(CONV,ID)).toBe("done");
  await resumed.flush();
  expect(calls).toEqual(expected);
  expect((await reopened.listOutbox())[0]?.parked).toBe(true);
 });
 it("skips a cooling row and its same-thread successor, then reclaims in enqueue order",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(1_000_000);
  vi.spyOn(Math,"random").mockReturnValue(0.5);
  const f=await setup();
  const other={...message,id:mailbox(2),conversationId:mailbox(3)};
  const later={...message,id:mailbox(1)};
  const inbox=new Map<string,MailboxEnvelope>();
  const sends:string[]=[];
  let sequence=0;
  const session=createMessagingSession(scope,f.history,async({action,args})=>{
   if(action==="HEAD") return emptyConversationHead(A,args.conversationId as string);
   if(action==="CONVERSATION_SYNC") return emptyConversationRange(args.head);
   if(action==="STATE_SYNC") return [];
   if(action==="SYNC") return [...inbox.values()];
   if(action==="ACK_CONVERSATION"){ inbox.clear(); return args.appliedThrough as number; }
   if(action!=="SEND") return null;
   const sent=[message,later,other].find(row=>row.id===args.messageId)!;
   sends.push(sent.id);
   if(sends.length===1) throw Object.assign(new Error("Pool timeout"),{code:"PGRST003",status:504});
   sequence++;
   const mailboxId=mailbox(20+sequence);
   inbox.set(mailboxId,{...scope,mailboxId,position:sequence,event:{kind:"TEXT",eventId:sent.id,sequence,message:sent}});
   return sent.id;
  });
  await session.send(message); await session.send(later); await session.send(other);
  await expect(session.flush()).rejects.toThrow("Pool timeout");
  expect(sends).toEqual([ID]);
  vi.setSystemTime(1_001_499);
  await session.sendNow(CONV,later.id);
  await expect(session.flush()).rejects.toThrow("Some messages could not send");
  expect(sends).toEqual([ID,other.id]);
  const before=new Map((await f.history.listOutbox()).map(row=>[row.messageId,row]));
  expect(before.get(ID)).toMatchObject({attempts:1,nextAttemptAt:1_001_500});
  expect(before.get(later.id)).toMatchObject({status:"QUEUED",attempts:0});
  vi.setSystemTime(1_001_500);
  await session.flush();
  expect(sends).toEqual([ID,other.id,ID,later.id]);
  expect(await f.history.listOutbox()).toEqual([]);
 });
 it("honors SQLite cooldown and park state across reopen in both claim paths",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"norfold-outbox-"));
  let now=1_000_000;
  const open=async()=>{
   const db=new DatabaseSync(join(dir,"history.db"));
   const driver:SqliteDriver={
    exec:sql=>db.exec(sql),
    all:<T>(sql:string,params:readonly SqliteValue[]=[])=>db.prepare(sql).all(...params) as T[],
    run:(sql,params=[])=>Number(db.prepare(sql).run(...params).changes),
    close:()=>db.close(),
   };
   return openSqliteMessagingHistory(driver,scope,{now:()=>now});
  };
  let history:MessagingHistory|undefined;
  try {
   history=await open();
   const later=mailbox(1);
   await history.enqueueOutgoing(message);
   await history.enqueueOutgoing({...message,id:later});
   const first=(await history.claimNextOutgoing())!;
   expect(first.message.id).toBe(ID);
   expect(await history.failOutgoing(first,now+1500)).toBe(true);
   await history.close();
   history=undefined;
   history=await open();
   now+=1499;
   expect(await history.claimSubmitted(ID)).toBeNull();
   expect(await history.claimSubmitted(later,true)).toBeNull();
   expect(await history.claimNextOutgoing()).toBeNull();
   now++;
   const retry=(await history.claimNextOutgoing())!;
   expect(retry).toMatchObject({message:{id:ID},attempt:2});
   expect(await history.failOutgoing(retry,null)).toBe(true);
   expect(await history.claimSubmitted(ID)).toBeNull();
   expect((await history.claimNextOutgoing())?.message.id).toBe(later);
   expect((await history.listOutbox()).find(row=>row.messageId===ID)).toMatchObject({status:"FAILED",attempts:2,parked:true});
  } finally {
   await history?.close();
   rmSync(dir,{recursive:true,force:true});
  }
 });
 it.each([
  { name:"keeps same-conversation submits in order on a frozen clock", secondConversation:CONV },
  { name:"issues both cross-conversation submits on a frozen clock", secondConversation:mailbox(10) },
 ])("$name",async({secondConversation})=>{
  const f=await setup();
  const firstHead=emptyConversationHead(A,CONV);
  const secondHead=emptyConversationHead(A,secondConversation);
  await f.history.commitConversationCheckpoint(firstHead,null);
  if(secondConversation!==CONV) await f.history.commitConversationCheckpoint(secondHead,null);
  const secondId=mailbox(11);
  const sends:Record<string,unknown>[]=[];
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const session=createMessagingSession(scope,f.history,async({action,args})=>{
   expect(action).toBe("SEND");
   sends.push(args);
   if(args.messageId===ID) await held;
   return args.messageId;
  });
  vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout"]});
  const before=Date.now();
  await session.send(message);
  const first=session.sendNow(CONV,ID);
  let second:ReturnType<typeof session.sendNow>|undefined;
  try {
   await settle(()=>sends.length===1);
   expect(sends[0]).toMatchObject({messageId:ID,expectedHead:firstHead});
   await session.send({...message,id:secondId,conversationId:secondConversation});
   let outcome:string|undefined;
   second=session.sendNow(secondConversation,secondId).then(value=>{outcome=value;return value;});
   await settle(()=>sends.length>1||outcome!==undefined);
   if(secondConversation===CONV){
    expect(outcome).toBe("queued");
    expect(sends.map(args=>args.messageId)).toEqual([ID]);
    expect(await f.history.listOutbox()).toContainEqual(expect.objectContaining({
     messageId:secondId,status:"QUEUED",attempts:0,
    }));
   }else{
    expect(sends.map(args=>args.messageId)).toEqual([ID,secondId]);
    expect(sends[1]).toMatchObject({conversationId:secondConversation,expectedHead:secondHead});
    await settle(()=>outcome!==undefined);
    expect(outcome).toBe("done");
   }
   expect(Date.now()).toBe(before);
  } finally {
   release();
   await Promise.all([first,second]);
  }
  if(secondConversation===CONV) await expect(session.sendNow(CONV,secondId)).resolves.toBe("done");
  expect(sends.map(args=>args.messageId)).toEqual([ID,secondId]);
  expect(Date.now()).toBe(before);
 });
 it("serializes concurrent submit and flush without resending an accepted message",async()=>{
  const f=await setup();
  const second=mailbox(1);
  const calls:unknown[]=[];
  let enter!:()=>void, release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;});
  const held=new Promise<void>(resolve=>{release=resolve;});
  let active=0, peak=0;
  const session=createMessagingSession(scope,f.history,async(input)=>{
   if(input.action!=="SEND") return f.rpc(input);
   calls.push(input.args.messageId);
   peak=Math.max(peak,++active);
   try {
    if(input.args.messageId===ID){ enter(); await held; }
    return input.args.messageId;
   } finally { active--; }
  });
  await session.send(message); await session.send({...message,id:second});
  const first=session.sendNow(CONV,ID);
  await entered;
  const overlapping=[session.flush(),session.sendNow(CONV,ID),session.sendNow(CONV,second)];
  try {
   // Let claims queued before this read run while the original RPC is held.
   const rows=await f.history.listOutbox();
   expect(rows.find(row=>row.messageId===second)).toMatchObject({status:"QUEUED",attempts:0});
   expect(calls).toEqual([ID]);
  } finally { release(); }
  await Promise.all([first,...overlapping]);
  await session.flush();
  expect(peak).toBe(1);
  expect(calls).toEqual([ID,second]);
  expect((await f.history.listOutbox()).filter(row=>row.accepted)).toHaveLength(2);
 });
 it("sends a new submit while a pass is inside another conversation's send",async()=>{
  const OTHER_CONV="00000000-0000-4000-8000-00000000000e";
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const sends:string[]=[];
  let otherEntered!:()=>void, releaseOther!:()=>void;
  const otherOnWire=new Promise<void>(resolve=>{otherEntered=resolve;});
  const otherReply=new Promise<void>(resolve=>{releaseOther=resolve;});
  const rpc:MessagingRpc=async(input)=>{
   if(input.action==="HEAD") return emptyConversationHead(A,input.args.conversationId as string);
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC"||input.action==="SYNC") return [];
   if(input.action!=="SEND") return null;
   sends.push(input.args.messageId as string);
   // The pass's own row reached the gateway and its reply has not arrived.
   if(input.args.conversationId===OTHER_CONV){ otherEntered(); await otherReply; }
   return input.args.messageId;
  };
  const session=createMessagingSession(scope,history,rpc);
  const other={...message,id:mailbox(4),conversationId:OTHER_CONV,body:"Another thread"};
  await session.send(other);
  const pass=session.flush();
  await otherOnWire;
  await session.send(message);
  const lane=session.sendNow(CONV,ID);
  await settle(()=>sends.includes(ID));
  // The pass's outgoing turn covers only its own claim. The person's send left
  // on the wire while that pass was still waiting for an unrelated reply, so a
  // read already in flight can no longer delay a SEND.
  expect(sends).toEqual([other.id,ID]);
  releaseOther();
  await Promise.all([pass,lane]);
 });
 it("does not report a row another lane is sending as a failed pass",async()=>{
  const f=await setup();
  await f.session.send(message);
  // Another lane of this account already took the durable claim, so this pass
  // can neither claim the row nor settle it.
  expect(await f.history.claimSubmitted(ID,true)).not.toBeNull();
  await expect(f.session.flush()).resolves.toMatchObject({inFlight:true});
  const rows=await f.history.listOutbox();
  expect(rows[0]).toMatchObject({status:"SENDING"});
  expect(rows[0]?.accepted).toBeUndefined();
 });
 it("reads only the sending conversation's boundary before the row is committed",async()=>{
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  const epoch="b".repeat(64);
  await history.cacheConversation({conversationId:CONV,peerId:B,mode:"CONNECTED",request:"NONE",requestEpoch:null,
   epoch,ownBlocked:false,ownDeclined:false,ownHidden:false,revision:1});
  const timeline:string[]=[];
  const session=createMessagingSession(scope,recorded(history,timeline),async()=>null);
  await session.send(message);
  // One conversation by id, then the durable commit: no account-wide summary
  // scan makes a send's cost grow with the rest of the history it holds.
  expect(timeline).toEqual(["getConversationEpoch","enqueueOutgoing"]);
  expect((await history.listOutbox())[0]?.expectedEpoch).toBe(epoch);
 });

 it.each([true,false])("does not resend a committed id after a lost reply (body available: %s)",async(available)=>{
  vi.useFakeTimers({toFake:["Date"]}); vi.setSystemTime(1_000_000);
  const f=await setup();
  let committed=false;
  const sends:unknown[]=[];
  const initial=emptyConversationHead(A,CONV);
  const head={...initial,revision:2,position:1,messageHead:1};
  const envelope:MailboxEnvelope={...scope,mailboxId:MAIL,position:1,event:{kind:"TEXT",eventId:ID,sequence:1,message}};
  const session=createMessagingSession(scope,f.history,async({action,args})=>{
   if(action==="HEAD") return committed ? head : initial;
   if(action==="CONVERSATION_SYNC") return committed ? {head,afterPosition:0,throughPosition:1,entries:[{
    kind:"MESSAGE",position:1,sourceId:ID,messageId:ID,publishedAt:900,
    ...(available ? {envelope} : {disposition:"UNAVAILABLE"}),
   }]} : emptyConversationRange(args.head);
   if(action==="STATE_SYNC"||action==="SYNC") return [];
   if(action==="SEND"){
    sends.push(args.messageId);
    committed=true;
    throw new TypeError("Response lost after commit");
   }
   return null;
  });
  await session.send(message);
  await expect(session.flush()).rejects.toThrow("Response lost after commit");
  const failed=(await f.history.listOutbox())[0];
  vi.setSystemTime(failed!.nextAttemptAt!);
  await session.flush();
  await session.sendNow(CONV,ID);
  expect(sends).toEqual([ID]);
  if(available) expect((await f.history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
  else expect((await f.history.listOutbox())[0]).toMatchObject({messageId:ID,accepted:true});
 });
 it.each([
  {code:"55P03",status:400,parked:false}, {code:"PGRST003",status:504,parked:false},
  {code:"",status:502,parked:false}, {code:"",status:503,parked:false},
  {code:"42501",status:400,parked:true}, {code:"22023",status:400,parked:true},
  {code:"23505",status:409,parked:true},
 ])("classifies Supabase body $code (HTTP $status) without changing the UI error",async({code,status,parked})=>{
  vi.useFakeTimers({toFake:["Date"]}); vi.setSystemTime(1_000_000);
  const f=await setup();
  const actions:unknown[]=[];
  exchange.rpc.mockImplementation((_name:string,input:{p_action:string;p_args:{head?:unknown}})=>({
   abortSignal:async()=>{
    actions.push(input.p_action);
    if(input.p_action==="SEND") return {data:null,status,error:{code,message:"Server refusal",details:"Fixture details"}};
    const data=input.p_action==="HEAD" ? emptyConversationHead(A,CONV)
     : input.p_action==="CONVERSATION_SYNC" ? emptyConversationRange(input.p_args.head) : [];
    return {data,error:null,status:200};
   },
  }));
  const session=createSupabaseMessagingSession(scope,f.history,{sessionId:DEVICE,platform:"web"});
  await session.send(message);
  await expect(session.flush()).rejects.toMatchObject({message:"Chat could not sync. Try again.",
   code,serverMessage:"Server refusal",details:"Fixture details",status});
  const row=(await f.history.listOutbox())[0];
  expect(row).toMatchObject({messageId:ID,status:"FAILED",attempts:1});
  expect(row?.parked===true).toBe(parked);
  if(!parked) expect(row?.nextAttemptAt).toBeGreaterThan(Date.now());
  expect(actions.filter(action=>action==="SEND")).toHaveLength(1);
  expect(actions.filter(action=>action==="HEAD")).toHaveLength(1);
 });
 it("releases the lease when the lane's attempt never becomes a send",async()=>{
  const f=await setup();
  f.failSend("Offline");
  await f.session.send(message);
  await expect(f.session.sendNow(CONV,ID)).rejects.toThrow("Offline");
  const failed=(await f.history.listOutbox())[0];
  // The row keeps its place and its attempt, but not the lease this lane took
  // for an attempt it could not complete.
  expect(failed).toMatchObject({messageId:ID,status:"FAILED",attempts:1});
  expect(failed?.token).toBeUndefined();
  expect(failed?.leaseUntil).toBeUndefined();
  expect((await f.history.getMessage(ID))?.server).toBeUndefined();
 });
 it("refuses an erased row instead of putting it on the wire",async()=>{
  const f=await setup();
  await f.session.send(message);
  await f.history.applyStateChange({...scope,change:{kind:"DELETE_FOR_ME",sequence:1,eventId:MAIL,
   conversationId:CONV,messageId:ID,messageSequence:1,authorId:A,recipientId:B,occurredAt:Date.now()}});
  expect(await f.history.listOutbox()).toEqual([]);
  await f.session.sendNow(CONV,ID);
  // Nothing was claimed or sent; the device already erased what it would send.
  expect(f.acked()).toBe(false);
  expect((await f.history.getMessage(ID))?.server).toBeUndefined();
 });
 /** One epoch-boundary conversation for the burst path. `answer` decides every
  * SEND_BATCH outcome and may move the head it discloses; accepted and replayed
  * items get the durable echo a real server would publish, so one flush proves
  * both the wire shape and the settlement. */
 type BatchArgs={conversationId:string;recipientId:string;messages:Array<{messageId:string;body:string}>;expectedHead:Record<string,unknown>;expectedEpoch?:string};
 type BurstAnswer=(items:BatchArgs["messages"],call:number,head:Record<string,unknown>)=>
  {head?:unknown;outcomes:Array<{messageId:string;status:string;code?:string}>};
 const BURST_EPOCH="b0".repeat(32);
 const burstBoundary={conversationId:CONV,peerId:B,mode:"CONNECTED" as const,request:"NONE" as const,
  requestEpoch:null,ownBlocked:false,ownDeclined:false,ownHidden:false,revision:1,epoch:BURST_EPOCH};
 /** `settle` stands in for the device-scoped cursor raise: undefined answers
  * like the real RPC, a throw is a refused or ambiguous settlement. */
 function burstRpc(answer:BurstAnswer, settle?:(through:number)=>unknown) {
  const initial={...emptyConversationHead(A,CONV),epoch:BURST_EPOCH};
  const batches:BatchArgs[]=[],sends:Array<Record<string,unknown>>=[],actions:string[]=[];
  const inbox=new Map<string,MailboxEnvelope>(); let sequence=0,calls=0;
  const echo=(messageId:string,body:string,messageType?:unknown)=>{
   sequence+=1; const mailboxId=mailbox(60+sequence);
   inbox.set(mailboxId,{...scope,mailboxId,position:sequence,event:{kind:"TEXT",eventId:messageId,sequence,
    message:{id:messageId,conversationId:CONV,authorId:A,recipientId:B,body,...(messageType?{messageType:messageType as "MEDIA"}:{})}}});
  };
  const rpc:MessagingRpc=async(input)=>{
   actions.push(input.action);
   if(input.action==="HEAD") return initial;
   if(input.action==="CONVERSATION_SYNC") return emptyConversationRange(input.args.head);
   if(input.action==="STATE_SYNC") return [];
   // The real mailbox read is capped at one page; a burst larger than a page is
   // delivered over more than one pass, never as an invalid oversized batch.
   if(input.action==="SYNC") return [...inbox.values()].slice(0,100);
   if(input.action==="ACK_CONVERSATION"){
    const through=input.args.appliedThrough as number;
    // A thrown `settle` is a refused raise: nothing below it is applied.
    if(settle) settle(through);
    for(const [id,entry] of inbox) if((entry.position??0)<=through) inbox.delete(id);
    return through;
   }
   if(input.action==="SEND"){
    const args=input.args as {messageId:string;body:string;messageType?:string};
    sends.push(args); echo(args.messageId,args.body,args.messageType); return args.messageId;
   }
   if(input.action!=="SEND_BATCH") return null;
   const args=input.args as BatchArgs; batches.push(args);
   const reply=answer(args.messages,++calls,args.expectedHead);
   for(const outcome of reply.outcomes) if(outcome.status==="ACCEPTED"||outcome.status==="REPLAY") {
    const item=args.messages.find(row=>row.messageId===outcome.messageId);
    if(item) echo(item.messageId,item.body);
   }
   return {head:reply.head??args.expectedHead,outcomes:reply.outcomes};
  };
  return {rpc,batches,sends,actions,pending:()=>inbox.size};
 }
 async function burstServer(answer:BurstAnswer, settle?:(through:number)=>unknown) {
  const factory=new IDBFactory();
  const history=await openWebMessagingHistory(scope,{indexedDB:factory}); handles.push(history);
  await history.cacheConversation(burstBoundary);
  const burst=burstRpc(answer,settle);
  return {factory,history,...burst,session:createMessagingSession(scope,history,burst.rpc)};
 }
 const acceptedBatch=(items:BatchArgs["messages"])=>({outcomes:items.map(item=>({messageId:item.messageId,status:"ACCEPTED"}))});
 it("sends a burst of ready texts in one ordered SEND_BATCH call",async()=>{
  const f=await burstServer(acceptedBatch);
  const second=mailbox(1);
  await f.session.send(message);
  await f.session.send({...message,id:second,body:"Second"});
  await f.session.flush();
  expect(f.batches).toHaveLength(1);
  expect(f.batches[0]!.messages.map(item=>item.messageId)).toEqual([ID,second]);
  expect(f.batches[0]!.expectedEpoch).toBe(BURST_EPOCH);
  expect(f.sends).toEqual([]);
  expect(await f.history.listOutbox()).toEqual([]);
  expect((await f.history.getMessage(second))?.server).toEqual({eventId:second,sequence:2});
 });
 it("caps one batch at 50 items and sends the remainder as its own call",async()=>{
  const f=await burstServer(acceptedBatch);
  const ids=Array.from({length:51},(_,index)=>mailbox(101+index));
  for(const [index,id] of ids.entries()) await f.session.send({...message,id,body:`m${index}`});
  await f.session.flush();
  expect(f.batches).toHaveLength(1);
  expect(f.batches[0]!.messages.map(item=>item.messageId)).toEqual(ids.slice(0,50));
  expect(f.sends.map(args=>args.messageId)).toEqual(ids.slice(50));
  expect(await f.history.listOutbox()).toEqual([]);
 });
 /** The burst defect: 101 sends must not become 101 settlements, the last batch
  * must not queue behind the previous batch's mailbox round trip, and the page
  * the server can serve in one read (100 rows) is not the whole burst. */
 it("dispatches a 101-message burst in two batches and a send, then settles one page and its remainder with two cursors",async()=>{
  const f=await burstServer(acceptedBatch);
  const ids=Array.from({length:101},(_,index)=>mailbox(1000+index));
  for(const [index,id] of ids.entries()) await f.session.send({...message,id,body:`m${index}`});
  await f.session.flush();
  // Two ordered batch calls of 50, then the single remaining row on its own
  // path, never a split or an oversized call.
  expect(f.batches.map(batch=>batch.messages.map(item=>item.messageId)))
   .toEqual([ids.slice(0,50),ids.slice(50,100)]);
  expect(f.sends.map(args=>args.messageId)).toEqual(ids.slice(100));
  expect(f.batches[0]!.conversationId).toBe(CONV);
  expect(f.batches[0]!.recipientId).toBe(B);
  // Both batches were on the wire before the pass read one echo page, and the
  // whole burst is one cursor: 10 exchanges for 101 messages — the first turn
  // opens the conversation prefix once, which every later turn reuses — then 3
  // more for the remainder: 13 in total, 2 of them settlements, not 101 ACKs.
  expect(f.actions).toEqual(["STATE_SYNC","HEAD","CONVERSATION_SYNC","SEND_BATCH",
   "HEAD","SEND_BATCH","HEAD","SEND","SYNC","ACK_CONVERSATION"]);
  // A regression to per-row settlement would add one ACK per delivered row here
  // (101 across the two passes) and no ACK_CONVERSATION at all, so these exact
  // arrays and the empty ACK filter both fail.
  expect(f.actions.filter(action=>action==="ACK")).toEqual([]);
  expect(f.actions.filter(action=>action==="ACK_CONVERSATION")).toHaveLength(1);
  // The server page holds 100 rows; the 101st is still queued for the next pass.
  expect(f.pending()).toBe(1);
  expect(await f.history.listOutbox()).toEqual([expect.objectContaining({messageId:ids[100],accepted:true})]);
  // Every message delivered so far carries its authoritative echo.
  const messages=await f.history.listMessages(CONV);
  expect(messages.filter(row=>row.server).map(row=>row.id).sort()).toEqual([...ids.slice(0,100)].sort());
  // The next pass reads the remainder and raises the same cursor once more; no
  // second settlement shape appears.
  await f.session.flush();
  expect(f.actions.slice(10)).toEqual(["STATE_SYNC","SYNC","ACK_CONVERSATION"]);
  expect(f.actions.filter(action=>action==="ACK")).toEqual([]);
  expect(f.actions.filter(action=>action==="ACK_CONVERSATION")).toHaveLength(2);
  expect(f.pending()).toBe(0);
  expect(await f.history.listOutbox()).toEqual([]);
  expect((await f.history.listMessages(CONV)).filter(row=>row.server)).toHaveLength(101);
 });
 it("retries the same cursor after an ambiguous settlement and never falls back to per-row ACKs",async()=>{
  let fail=true;
  const f=await burstServer(acceptedBatch,through=>{
   if(fail) throw new Error("Chat could not sync. Try again.");
   return through;
  });
  const second=mailbox(1);
  await f.session.send(message); await f.session.send({...message,id:second,body:"Second"});
  await f.session.flush();
  // The refusal keeps the position queued: one bulk raise, no per-row fallback,
  // and the messages themselves are still durable and settled for the person.
  expect(f.actions.filter(action=>action==="ACK_CONVERSATION")).toHaveLength(1);
  expect(f.actions.filter(action=>action==="ACK")).toEqual([]);
  expect(f.sends).toEqual([]);
  expect(await f.history.listOutbox()).toEqual([]);
  expect((await f.history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
  expect((await f.history.getMessage(second))?.server).toEqual({eventId:second,sequence:2});
  // The next pass sends the same position again, still in bulk; the server keeps
  // the greatest value, so the duplicate raise is harmless.
  fail=false;
  vi.useFakeTimers({toFake:["Date"]}); vi.setSystemTime(Date.now()+60_000);
  await f.session.sync();
  expect(f.actions.filter(action=>action==="ACK_CONVERSATION")).toHaveLength(2);
  expect(f.actions.filter(action=>action==="ACK")).toEqual([]);
  expect(f.pending()).toBe(0);
 });
 it("caps one batch at 100000 body units and never splits a message",async()=>{
  const f=await burstServer(acceptedBatch);
  const ids=[mailbox(1),mailbox(2),mailbox(3)];
  for(const id of ids) await f.session.send({...message,id,body:"x".repeat(50_000)});
  await f.session.flush();
  expect(f.batches).toHaveLength(1);
  expect(f.batches[0]!.messages.map(item=>item.messageId)).toEqual(ids.slice(0,2));
  expect(f.batches[0]!.messages.reduce((total,item)=>total+item.body.length,0)).toBe(100_000);
  expect(f.sends.map(args=>args.messageId)).toEqual(ids.slice(2));
  expect(await f.history.listOutbox()).toEqual([]);
 });
 it("applies mixed batch outcomes per entry and parks only the refused one",async()=>{
  const first=ID,second=mailbox(1),third=mailbox(2),ids=[first,second,third];
  const f=await burstServer((items)=>({outcomes:items.map(item=>item.messageId===first
   ? {messageId:item.messageId,status:"ACCEPTED"}
   : item.messageId===second ? {messageId:item.messageId,status:"REPLAY"}
   : {messageId:item.messageId,status:"REFUSED",code:"UNSUPPORTED_MESSAGE_TYPE"})}));
  for(const [index,id] of ids.entries()) await f.session.send({...message,id,body:`m${index}`});
  await f.session.flush();
  // One call settled all three by their own outcome: the refused entry is the
  // only one parked, and nothing is retried by this pass.
  expect(f.batches).toHaveLength(1);
  expect(f.sends).toEqual([]);
  expect(await f.history.listOutbox()).toEqual([{messageId:third,status:"FAILED",attempts:1,
   expectedEpoch:BURST_EPOCH,parked:true}]);
  expect((await f.history.getMessage(first))?.server).toEqual({eventId:first,sequence:1});
  expect((await f.history.getMessage(second))?.server).toEqual({eventId:second,sequence:2});
  expect((await f.history.getMessage(third))?.server).toBeUndefined();
 });
 it("retries one refused batch once against the head the refusal disclosed",async()=>{
  const next={...emptyConversationHead(A,CONV),epoch:BURST_EPOCH,revision:2,position:1,messageHead:1};
  const f=await burstServer((items,call)=>({head:next,outcomes:items.map(item=>({
   messageId:item.messageId,status:call===1?"REFUSED":"ACCEPTED",...(call===1?{code:"STALE_HEAD"}:{})}))}));
  const second=mailbox(1);
  await f.session.send(message); await f.session.send({...message,id:second,body:"Second"});
  await f.session.flush();
  // One repair: the disclosed head is reused for the retry, with no extra HEAD
  // read and no item sent twice as a new identity.
  expect(f.batches).toHaveLength(2);
  expect(f.batches.map(batch=>batch.messages.map(item=>item.messageId))).toEqual([[ID,second],[ID,second]]);
  expect(f.batches.map(batch=>batch.expectedHead.position)).toEqual([0,1]);
  expect(f.actions.filter(action=>action==="HEAD")).toHaveLength(1);
  expect(await f.history.listOutbox()).toEqual([]);
  expect((await f.history.getMessage(ID))?.server).toEqual({eventId:ID,sequence:1});
 });
 it("claims the same burst run through the SQLite adapter in enqueue order",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"norfold-burst-"));
  const db=new DatabaseSync(join(directory,"history.db"));
  const history=await openSqliteMessagingHistory({
   exec:sql=>db.exec(sql),
   all:<T>(sql:string,params:readonly SqliteValue[]=[])=>db.prepare(sql).all(...params) as T[],
   run:(sql,params=[])=>Number(db.prepare(sql).run(...params).changes),
   close:()=>db.close(),
  },scope);
  try {
   await history.cacheConversation(burstBoundary);
   const burst=burstRpc(acceptedBatch);
   const session=createMessagingSession(scope,history,burst.rpc);
   const second=mailbox(1);
   await session.send(message); await session.send({...message,id:second,body:"Second"});
   await session.flush();
   // Both canonical stores claim the same ordered run; this lane's statements are
   // not merely mirrored by the web adapter's tests.
   expect(burst.batches).toHaveLength(1);
   expect(burst.batches[0]!.messages.map(item=>item.messageId)).toEqual([ID,second]);
   expect(burst.sends).toEqual([]);
   expect(await history.listOutbox()).toEqual([]);
   expect((await history.getMessage(second))?.server).toEqual({eventId:second,sequence:2});
  } finally {
   await history.close();
   rmSync(directory,{recursive:true,force:true});
  }
 });
 it("does not kick a per-message wake for a settled batch",async()=>{
  const f=await setup();
  await f.history.cacheConversation({conversationId:CONV,peerId:B,mode:"CONNECTED",
   request:"NONE",requestEpoch:null,ownBlocked:false,ownDeclined:false,ownHidden:false,revision:1,epoch:BURST_EPOCH});
  const actions:string[]=[];
  exchange.rpc.mockImplementation((_name:string,input:{p_action:string;
   p_args:{head?:unknown;messages?:Array<{messageId:string}>;messageId?:string}})=>({
   abortSignal:async()=>{
    actions.push(input.p_action);
    if(input.p_action==="SEND_BATCH") return {data:{head:{...emptyConversationHead(A,CONV),epoch:BURST_EPOCH},
     outcomes:(input.p_args.messages??[]).map(item=>({messageId:item.messageId,status:"REPLAY"}))},error:null,status:200};
    if(input.p_action==="SEND") return {data:input.p_args.messageId,error:null,status:200};
    const data=input.p_action==="HEAD" ? {...emptyConversationHead(A,CONV),epoch:BURST_EPOCH}
     : input.p_action==="CONVERSATION_SYNC" ? emptyConversationRange(input.p_args.head) : [];
    return {data,error:null,status:200};
   },
  }));
  const session=createSupabaseMessagingSession(scope,f.history,{sessionId:DEVICE,platform:"web"});
  const later=mailbox(2);
  await session.send(message); await session.send({...message,id:mailbox(1),body:"Third"});
  await session.flush();
  expect(actions.filter(action=>action==="SEND_BATCH")).toHaveLength(1);
  expect(actions).not.toContain("SEND");
  // A batch is one accepted call; accepted items invent no per-message kick.
  expect(wake.kick).not.toHaveBeenCalled();
  // The single-row path still keeps the existing kick, so the recorder is live.
  await session.send({...message,id:later,body:"Later"});
  await session.flush();
  expect(wake.kick).toHaveBeenCalledExactlyOnceWith(A,later);
 });
 /** The caught-up page must reach the dedicated device-scoped cursor RPC, not the
  * generic exchange: the page settlement is its own server contract. */
 it("maps a caught-up page to the dedicated conversation cursor RPC",async()=>{
  const f=await setup();
  const rows=Array.from({length:4},(_,index)=>{
   const id=mailbox(400+index);
   return {...scope,mailboxId:mailbox(300+index),position:index+1,event:{kind:"TEXT" as const,eventId:id,sequence:index+1,
    message:{...message,id,body:`page ${index}`}}};
  });
  const calls:Array<{name:string;args:Record<string,unknown>}>=[];
  exchange.rpc.mockImplementation((name:string,args:Record<string,unknown>)=>({
   abortSignal:async()=>{
    calls.push({name,args});
    if(name==="findback_chat_ack_conversation") return {data:args.p_applied_through,error:null,status:200};
    return {data:name==="findback_chat_exchange"
     ? (args.p_action==="SYNC" ? rows : [])
     : null,error:null,status:200};
   },
  }));
  const session=createSupabaseMessagingSession(scope,f.history,{sessionId:DEVICE,platform:"web"});
  await session.sync();
  const settled=calls.filter(call=>call.name==="findback_chat_ack_conversation");
  expect(settled).toHaveLength(1);
  expect(settled[0]!.args).toEqual({p_device_id:DEVICE,p_conversation_id:CONV,p_applied_through:4});
  // No per-row exchange was issued for the page.
  expect(calls.filter(call=>call.name==="findback_chat_exchange"&&call.args.p_action==="ACK")).toEqual([]);
 });
});
