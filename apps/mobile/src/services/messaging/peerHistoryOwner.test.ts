// @vitest-environment node
import { describe,expect,it } from "vitest";
import { createPeerHistoryOwner } from "./peerHistoryOwner";
import { IDBFactory } from "fake-indexeddb";
import { openWebMessagingHistory } from "./indexedDbHistory";
const id=(n:number)=>`00000000-0000-4000-8000-${n.toString().padStart(12,"0")}`;
describe("one foreground peer discovery owner",()=>{
 const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
 async function settle(ready:()=>boolean){
  for(let attempt=0;attempt<2_000 && !ready();attempt++) await new Promise<void>(resolve=>setImmediate(resolve));
  expect(ready()).toBe(true);
 }
 it("coalesces incoming polls and cancels account-switch work before discovery",async()=>{
  const history=await openWebMessagingHistory({accountId:id(1),deviceId:id(2)},{indexedDB:new IDBFactory()});
  const controller=new AbortController();let pendingResolve!:(v:unknown)=>void;const calls:string[]=[];
  const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},history,{signal:controller.signal,backendUrl:"https://peer.example.test",
   active:()=>true,rpc:async(action)=>{calls.push(action);return new Promise(resolve=>{pendingResolve=resolve;});},
   authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
  try{
   const first=owner.poll(),second=owner.poll();expect(calls).toEqual(["PENDING"]);
   controller.abort();pendingResolve([]);await Promise.all([first,second]);expect(calls).toEqual(["PENDING"]);
   await owner.poll();expect(calls).toHaveLength(1);
  }finally{owner.close();await history.close();}
 });
 it("asks for one conversation now, follows up once, and stops on close",async()=>{
  const history=await openWebMessagingHistory({accountId:id(1),deviceId:id(2)},{indexedDB:new IDBFactory()});
  const controller=new AbortController();
  const calls:Array<{action:string;args:Record<string,unknown>}>=[];const opened:string[]=[];
  const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},history,{signal:controller.signal,backendUrl:"https://peer.example.test",
   active:()=>true,rpc:async(action,args)=>{calls.push({action,args});return [];},
   authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{},
   connection:()=>{opened.push("open");throw new Error("no connection in this test");}});
  try{
   // A wake for the open thread is a known need, so it is not left behind the
   // four-second tick: the request names that conversation immediately.
   owner.repair(id(9));
   await settle(()=>calls.length===2);
   expect(calls.map(call=>call.action)).toEqual(["PENDING","DISCOVER"]);
   expect(calls[1]!.args).toEqual({conversationId:id(9)});
   // Nothing was launched: the server offered no device for that conversation,
   // and an offer for another conversation would never have been usable here.
   expect(opened).toEqual([]);
   // One bounded follow-up listens again without another discovery.
   await wait(500);
   expect(calls.map(call=>call.action)).toEqual(["PENDING","DISCOVER","PENDING"]);
   owner.close();
   await wait(900);
   expect(calls).toHaveLength(3);
  }finally{owner.close();await history.close();}
 });
 it("coalesces a burst of requests into one look instead of one pair per pass",async()=>{
  const history=await openWebMessagingHistory({accountId:id(1),deviceId:id(2)},{indexedDB:new IDBFactory()});
  const controller=new AbortController();
  const calls:string[]=[];
  const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},history,{signal:controller.signal,backendUrl:"https://peer.example.test",
   active:()=>true,rpc:async(action)=>{calls.push(action);return [];},
   authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
  try{
   // Three passes name the same open thread before the first look leaves.
   owner.repair(id(9));owner.repair(id(9));owner.repair(id(9));
   await settle(()=>calls.length===2);
   await wait(50);
   // One PENDING and one DISCOVER for the burst, not three of each.
   expect(calls).toEqual(["PENDING","DISCOVER"]);
  }finally{owner.close();await history.close();}
 });
 it("does not look for peer content while the owner is inactive",async()=>{
  const history=await openWebMessagingHistory({accountId:id(1),deviceId:id(2)},{indexedDB:new IDBFactory()});
  const controller=new AbortController();const calls:string[]=[];
  const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},history,{signal:controller.signal,backendUrl:"https://peer.example.test",
   active:()=>false,rpc:async(action)=>{calls.push(action);return [];},
   authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
  try{
   owner.repair(id(9));
   await wait(50);
   expect(calls).toEqual([]);
  }finally{owner.close();await history.close();}
 });
});
