// @vitest-environment node
import { describe,expect,it,vi } from "vitest";
import { createPeerHistoryOwner } from "./peerHistoryOwner";
import type { MessagingHistory } from "./history";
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
  it("bounds automatic looks to one per conversation floor and re-opens after it",async()=>{
   vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
   try{
    vi.setSystemTime(1_000_000);
    const controller=new AbortController(),calls:string[]=[];
    // `repair` only touches the transport; the poll that reads conversations is
    // never started here, so a stub keeps this test off storage timers.
    const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},
     {listConversations:async()=>[]} as unknown as MessagingHistory,
     {signal:controller.signal,backendUrl:"https://peer.example.test",
      active:()=>true,rpc:async(action)=>{calls.push(action);return [];},
      authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
    // One admitted look, including its own two follow-up listens.
    owner.repair(id(9));
    await settle(()=>calls.length===2);
    expect(calls).toEqual(["PENDING","DISCOVER"]);
    // One request per second for nineteen seconds buys nothing: the floor is per
    // conversation, and the look's follow-ups are the only PENDINGs added.
    for(let second=1;second<=19;second++){
     await vi.advanceTimersByTimeAsync(1_000);
     owner.repair(id(9));
    }
    expect(calls.filter(action=>action==="DISCOVER")).toHaveLength(1);
    expect(calls.filter(action=>action==="PENDING")).toHaveLength(3);
    // At the floor the next request is a new look again, and a second request in
    // the same instant is still refused.
    await vi.advanceTimersByTimeAsync(1_000);
    owner.repair(id(9));owner.repair(id(9));
    await settle(()=>calls.filter(action=>action==="DISCOVER").length===2);
    expect(calls.filter(action=>action==="DISCOVER")).toHaveLength(2);
    expect(calls.filter(action=>action==="PENDING")).toHaveLength(4);
    owner.close();
   }finally{vi.useRealTimers();}
  });
  it("looks for every conversation admitted behind one running look",async()=>{
   const history=await openWebMessagingHistory({accountId:id(1),deviceId:id(2)},{indexedDB:new IDBFactory()});
   const controller=new AbortController();
   const calls:Array<{action:string;conversationId?:string}>=[];let releaseFirst!:()=>void;
   const gate=new Promise<void>(resolve=>{releaseFirst=resolve;});let parked=false;
   const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},history,{signal:controller.signal,backendUrl:"https://peer.example.test",
    active:()=>true,rpc:async(action,args)=>{
      calls.push({action,conversationId:args.conversationId as string|undefined});
      // The first look is parked in its PENDING read, so the other two
      // conversations are admitted while it is still running.
      if(action==="PENDING" && !parked){parked=true;await gate;}
      return [];
    },
    authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
   try{
    owner.repair(id(2));
    await settle(()=>calls.length===1);
    owner.repair(id(3));owner.repair(id(4));
    releaseFirst();
    // Every admitted conversation gets its own look, one at a time and with its
    // own follow-up window. One slot would have let the last request evict the
    // other.
    await vi.waitFor(()=>expect(calls.filter(call=>call.action==="DISCOVER").map(call=>call.conversationId))
      .toEqual([id(2),id(3),id(4)]),{timeout:12_000});
   }finally{owner.close();await history.close();}
  });
  it("retains a look admitted behind one that finished while the owner was inactive",async()=>{
   const history=await openWebMessagingHistory({accountId:id(1),deviceId:id(2)},{indexedDB:new IDBFactory()});
   const controller=new AbortController();
   const calls:Array<{action:string;conversationId?:string}>=[];let releaseFirst!:()=>void;
   const gate=new Promise<void>(resolve=>{releaseFirst=resolve;});let parked=false,active=true;
   const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},history,{signal:controller.signal,backendUrl:"https://peer.example.test",
    active:()=>active,rpc:async(action,args)=>{
      calls.push({action,conversationId:args.conversationId as string|undefined});
      if(action==="PENDING" && !parked){parked=true;await gate;}
      return [];
    },
    authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
   try{
    owner.repair(id(2));
    await settle(()=>calls.length===1);
    // Admitted while the first look runs, then the owner stops being eligible
    // before the queued look could start.
    owner.repair(id(3));
    active=false;
    releaseFirst();
    await vi.waitFor(()=>expect(calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(2)))
      .toHaveLength(1),{timeout:10_000});
    // Let the first look's own follow-up window close. Its neighbour is
    // retained, not drained while inactive: no read, no floor, no evidence.
    await wait(2_500);
    expect(calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(3))).toEqual([]);
    // Eligible again: the retained request runs on the ordinary tick.
    active=true;
    await owner.poll();
    await vi.waitFor(()=>expect(calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(3)))
      .toHaveLength(1),{timeout:10_000});
   }finally{owner.close();await history.close();}
  });
  it("starts the floor when a queued look starts, not when it was admitted",async()=>{
   vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
   try{
    vi.setSystemTime(2_000_000);
    const controller=new AbortController();
    const calls:Array<{action:string;conversationId?:string}>=[];let releaseFirst!:()=>void;
    const gate=new Promise<void>(resolve=>{releaseFirst=resolve;});let parked=false;let secondStart=0;
    // `repair` only touches the transport; the poll that reads conversations is
    // never started here, so a stub keeps this test off storage timers.
    const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},
     {listConversations:async()=>[]} as unknown as MessagingHistory,
     {signal:controller.signal,backendUrl:"https://peer.example.test",active:()=>true,
      rpc:async(action,args)=>{
        calls.push({action,conversationId:args.conversationId as string|undefined});
        if(action==="PENDING" && !parked){parked=true;await gate;}
        if(action==="DISCOVER" && args.conversationId===id(3) && !secondStart)secondStart=Date.now();
        return [];
      },
      authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
    try{
     // The first look is parked for five seconds. The second conversation is
     // admitted immediately, but its own look cannot start until the first ends.
     owner.repair(id(2));
     await settle(()=>calls.length===1);
     owner.repair(id(3));
     await vi.advanceTimersByTimeAsync(5_000);
     releaseFirst();
     // The first look finishes its own read before its follow-up window runs.
     await settle(()=>calls.some(call=>call.action==="DISCOVER"&&call.conversationId===id(2)));
     // Drain the first look's follow-up window, then the queued look starts.
     await vi.advanceTimersByTimeAsync(2_000);
     await settle(()=>secondStart>0);
     expect(calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(3))).toHaveLength(1);
     // Its floor began when it started, not when it was admitted. Measured from
     // admission this request would already be a new look.
     vi.setSystemTime(secondStart+19_000);
     expect(owner.repair(id(3))).toBe(false);
     expect(calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(3))).toHaveLength(1);
     // The refusal did not restart the window either: it still opens at +20 s.
     vi.setSystemTime(secondStart+20_000);
     expect(owner.repair(id(3))).toBe(true);
     await settle(()=>calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(3)).length===2);
     expect(calls.filter(call=>call.action==="DISCOVER"&&call.conversationId===id(3))).toHaveLength(2);
    }finally{owner.close();}
   }finally{vi.useRealTimers();}
  });
  /**
   * The floor has to bind every path that starts a peer session, not only the
   * one `repair()` admits. The 4 s tick and the follow-up window used to launch
   * a conversation whose body never arrives as often as they noticed it, so one
   * conversation could open a session every tick for the life of the
   * relationship — the chain that measured as six or seven peer calls inside a
   * second, repeating every few seconds.
   */
  it("bounds the tick's session launches to one per conversation window",async()=>{
   vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
   try{
    vi.setSystemTime(3_000_000);
    const controller=new AbortController();
    const calls:string[]=[];
    const epoch="a".repeat(64);
    // Two installations of the same peer conversation, offered by every tick.
    const offered=[
     {peerAccountId:id(1),targetDeviceId:id(3),conversationId:id(9),epoch,sessionId:id(21)},
     {peerAccountId:id(1),targetDeviceId:id(4),conversationId:id(9),epoch,sessionId:id(22)},
    ];
    const owner=createPeerHistoryOwner({accountId:id(1),deviceId:id(2)},
     {listConversations:async()=>[]} as unknown as MessagingHistory,
     {signal:controller.signal,backendUrl:"https://peer.example.test",active:()=>true,
      rpc:async(action:unknown)=>{
        calls.push(action as string);
        // An offered session this device cannot adopt: the launch reaches its
        // transport and fails, which is what a peer that is not there looks like.
        return action==="PENDING"?offered:{};
      },
      authority:async()=>[],signPeer:async()=>{throw new Error("must not sign");},beforeImport:async()=>{},onImport:()=>{}});
    const sessions=()=>calls.filter(action=>action==="READ").length;
    try{
     owner.start();
     await settle(()=>sessions()===1);
     // The second installation of the same conversation is not a second look.
     expect(sessions()).toBe(1);
     await vi.advanceTimersByTimeAsync(16_000);
     expect(sessions()).toBe(1);
     // Inside the window every tick is refused; at the floor the conversation is
     // looked at again, exactly once.
     await vi.advanceTimersByTimeAsync(4_000);
     await settle(()=>sessions()===2);
     expect(sessions()).toBe(2);
     owner.close();
     await vi.advanceTimersByTimeAsync(8_000);
     expect(sessions()).toBe(2);
    }finally{owner.close();}
   }finally{vi.useRealTimers();}
  });
});
