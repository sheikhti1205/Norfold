import type { MessagingHistory, MessagingScope } from "./history";
import { browserPeerConnection, openPeerSession, type PeerSessionPorts, type PeerSession } from "./peerSession";
import { exchangePeerHistory } from "./peerHistoryExchange";
import type { HistoryCandidate, PeerHistoryScope } from "./peerHistory";
import { uuid } from "./validation";

interface Target {peerAccountId:string;targetDeviceId:string;conversationId:string;epoch:string;sessionId?:string}
function targets(input:unknown,incoming=false):Target[]{
  if(!Array.isArray(input) || input.length>(incoming?16:40))throw new Error("Peer discovery unavailable");
  return input.map(v=>{
    if(!v || typeof v!=="object" || Array.isArray(v) || Object.keys(v).length!==(incoming?5:4)
      || typeof v.epoch!=="string" || !/^[0-9a-f]{64}$/.test(v.epoch))throw new Error("Peer discovery unavailable");
    return {peerAccountId:uuid(v.peerAccountId),targetDeviceId:uuid(v.targetDeviceId),conversationId:uuid(v.conversationId),epoch:v.epoch,
      ...(incoming?{sessionId:uuid(v.sessionId)}:{})};
  });
}
/** Canonical runtime owns one foreground discovery scheduler, at most two
 * admitted conversation channels. Every job uses the same Auth/session signer
 * and durable history. No detached writer, stored grant or body-bearing signal.
 * Silent fallback preserves ordinary mailbox/Drive behavior when no peer exists. */
export function createPeerHistoryOwner(scope: MessagingScope, history: MessagingHistory, ports: {
  signal:AbortSignal;backendUrl:string;active():boolean;
  rpc(action:string,args:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
  authority(sessionId:string,candidates:HistoryCandidate[],signal:AbortSignal):Promise<unknown>;
  signPeer:PeerSessionPorts["signPeer"];
  beforeImport():Promise<void>;onImport():void|Promise<void>;
  connection?:PeerSessionPorts["connection"];
}){
  const lifetime=new AbortController();
  const jobs=new Map<string,AbortController>(),retryAfter=new Map<string,number>();
  let timer:ReturnType<typeof setTimeout>|null=null,closed=false,started=false,pending:Promise<void>|null=null;
  let discoveryAt=0,conversationOffset=0;
  const key=(t:Target)=>`${t.peerAccountId}:${t.targetDeviceId}:${t.conversationId}`;
  // Deterministic initiator avoids duplicate opposite OPENs. Both production
  // devices still listen/adopt continuously while active.
  const initiator=(t:Target)=>`${scope.accountId}:${scope.deviceId}`<`${t.peerAccountId}:${t.targetDeviceId}`;
  const close=()=>{
    if(closed)return;closed=true;lifetime.abort();if(timer)clearTimeout(timer);timer=null;
    for(const job of jobs.values())job.abort();jobs.clear();ports.signal.removeEventListener("abort",close);
  };
  ports.signal.addEventListener("abort",close,{once:true});if(ports.signal.aborted)close();
  function launch(target:Target,admitted=false){
    const id=key(target), now=Date.now();
    if(closed || jobs.size>=2 || jobs.has(id) || (retryAfter.get(id)??0)>now)return;
    // The floor binds every automatic look, not only the ones `repair()` admits.
    // The tick's `PENDING` and discovery launches, and the follow-up window's,
    // used to start a session for a conversation whose body never arrives as
    // often as they noticed it — one per tick plus one per follow-up — so the
    // per-conversation window bounded nothing but the pass path. A look that
    // already consumed this conversation's window is its own launch and passes;
    // nothing else starts a session inside it.
    //
    // A separate record from `repairAt`: a background launch must not spend the
    // window a waking pass is entitled to, or a known need would wait behind the
    // tick that ran a moment earlier.
    if(!admitted){
      for(const [seen,at] of launchAt)if(now-at>=REPAIR_FLOOR_MS)launchAt.delete(seen);
      if((launchAt.get(target.conversationId)??0)+REPAIR_FLOOR_MS>now)return;
    }
    // Consumed when the session actually starts, so a request that waited behind
    // another look keeps its own window.
    launchAt.set(target.conversationId,now);
    const job=new AbortController();jobs.set(id,job);
    const abort=()=>job.abort();lifetime.signal.addEventListener("abort",abort,{once:true});
    const deadline=setTimeout(abort,125_000);
    void(async()=>{
      let peer:PeerSession|undefined;
      try{
        const live=()=>job.signal.throwIfAborted();
        const rpc=(action:string,args:Record<string,unknown>)=>ports.rpc(action,args,job.signal);
        peer=await openPeerSession({...scope,...target},{signal:job.signal,backendUrl:ports.backendUrl,
          devices:async()=>[],connection:ports.connection??browserPeerConnection,signPeer:ports.signPeer,
          signaling:{open:()=>rpc("OPEN",{conversationId:target.conversationId,epoch:target.epoch,peerAccountId:target.peerAccountId,targetDeviceId:target.targetDeviceId}),
            read:(sessionId,after)=>rpc("READ",{sessionId,after}),write:(sessionId,type,data)=>rpc("WRITE",{sessionId,type,data}),
            close:async(sessionId)=>{await ports.rpc("CLOSE",{sessionId},new AbortController().signal);}},
          // A content-free scoped handshake, not an account-wide manifest/head.
          manifest:async()=>({version:1,...scope,generatedAt:Date.now(),conversations:[],stateSequence:0,media:[]}),
          known:()=>({conversations:[target.conversationId],media:[]})});
        live();const sessionId=peer.sessionId;
        const historyScope:PeerHistoryScope={accountId:scope.accountId,...target};
        await exchangePeerHistory(historyScope,peer.channel,{signal:job.signal,history,
          check:async()=>{const r=await rpc("CHECK",{sessionId}) as Record<string,unknown>;live();
            return r.accountId===scope.accountId && r.peerAccountId===target.peerAccountId && r.conversationId===target.conversationId
              && r.epoch===target.epoch && r.sessionId===sessionId;},
          authority:candidates=>ports.authority(sessionId,candidates,job.signal),beforeImport:ports.beforeImport,onImport:ports.onImport});
        retryAfter.set(id,Date.now()+300_000);
        // Both sides awaited durable DONE for every outgoing page. Give the
        // final content-free completion control time to drain before RTC close.
        await new Promise<void>(resolve=>{
          const done=()=>{clearTimeout(grace);job.signal.removeEventListener("abort",done);resolve();};
          const grace=setTimeout(done,1_000);job.signal.addEventListener("abort",done,{once:true});if(job.signal.aborted)done();
        });
      }catch{retryAfter.set(id,Date.now()+20_000);}
      finally{
        peer?.close();job.abort();clearTimeout(deadline);lifetime.signal.removeEventListener("abort",abort);jobs.delete(id);
      }
    })();
  }
  function poll():Promise<void>{
    if(closed || !ports.active())return Promise.resolve();
    if(pending)return pending;
    const work=async()=>{
      try{
        const incoming=targets(await ports.rpc("PENDING",{},lifetime.signal),true);
        lifetime.signal.throwIfAborted();for(const target of incoming)launch(target);
        if(Date.now()<discoveryAt || jobs.size>=2)return;
        discoveryAt=Date.now()+15_000;
        const rows=await history.listConversations();lifetime.signal.throwIfAborted();
        // Walk all conversations over successive polls; never let a failed old
        // device permanently starve other shared conversations.
        for(let n=0;n<Math.min(4,rows.length) && jobs.size<2;n++){
          const conversationId=rows[conversationOffset++%rows.length]!.conversationId;
          const discovered=targets(await ports.rpc("DISCOVER",{conversationId},lifetime.signal));
          lifetime.signal.throwIfAborted();
          for(const target of discovered){
            // Deterministic initiator avoids duplicate opposite OPENs. Both
            // production devices still listen/adopt continuously while active.
            if(initiator(target))launch(target);
          }
        }
      }catch{/* Optional transport unavailable: no reset, no false ready claim. */}
      finally{
        // A look retained while this owner was inactive or every session slot
        // was busy resumes here as soon as the ordinary tick is eligible again.
        // In `finally`, so the discovery throttle or a full channel set cannot
        // skip the only drain this tick has.
        drainQueued();
      }
    };
    pending=work().finally(()=>{pending=null;});return pending;
  }
  /**
   * What one look managed to do: `looked` issued its reads, `blocked` could not
   * start (inactive or every peer-session slot taken), and `failed` reached the
   * transport and did not complete. Only `blocked` is worth retaining; a failed
   * attempt is an attempt, and requeueing it here would spin without a deadline.
   */
  type Look="looked"|"blocked"|"failed";
  /**
   * Look for this one conversation's content now.
   *
   * The 4 s tick exists so background repair stays cheap. A wake for the open
   * thread, or a send that just became a position this account's other device
   * must fetch, is a *known* need: leaving it behind that tick puts a body
   * behind a timer. Scoped to the named conversation, so a wake that concerns
   * another thread still never starts an exchange for this one. A peer can offer
   * its session a moment after this device looks, so one bounded follow-up
   * window listens again before the ordinary tick resumes.
   */
  function repairNow(conversationId:string,discover:boolean,admitted=false):Promise<Look>{
    if(closed || !ports.active())return Promise.resolve("blocked");
    const id=uuid(conversationId);
    const work=async():Promise<Look>=>{
      const incoming=targets(await ports.rpc("PENDING",{},lifetime.signal),true);
      lifetime.signal.throwIfAborted();
      for(const target of incoming)if(target.conversationId===id)launch(target,admitted);
      if(!discover)return "looked";
      // Two sessions already occupying the channels cannot take another, so a
      // DISCOVER now could only be dropped. That is not a completed look: the
      // caller releases its floor and keeps the request for a later slot.
      if(jobs.size>=2)return "blocked";
      const discovered=targets(await ports.rpc("DISCOVER",{conversationId:id},lifetime.signal));
      lifetime.signal.throwIfAborted();
      for(const target of discovered)if(target.conversationId===id && initiator(target))launch(target,admitted);
      return "looked";
    };
    return work().catch(()=>"failed");
  }
  /**
   * One bounded follow-up window: a peer can offer its session a moment after
   * this device looks, so listen again without another discovery.
   */
  function followUp(id:string):Promise<void>{
    return new Promise<void>(resolve=>{
      if(closed){resolve();return;}
      const timers:ReturnType<typeof setTimeout>[]=[];
      const done=()=>{for(const held of timers)clearTimeout(held);lifetime.signal.removeEventListener("abort",done);resolve();};
      lifetime.signal.addEventListener("abort",done,{once:true});
      const delays=[400,1_200];
      let next=0;
      const step=()=>{
        if(next>=delays.length){done();return;}
        // Not admitted: this window only listens for a session the peer offers,
        // it does not buy a second one inside the look's own floor.
        timers.push(setTimeout(()=>{void repairNow(id,false,false).finally(step);},delays[next++]!));
      };
      step();
    });
  }
  /**
   * Hard floor between automatic looks for one conversation.
   *
   * A body this device's mailbox cannot carry can stay missing for the life of
   * the relationship, so a look admitted per pass would be a permanent stream of
   * them. The window is longer than one look plus its follow-up window (~1.6 s)
   * and at least as long as the tick's own 15 s discovery throttle, so an
   * automatic look never re-discovers more often than the cheap background path.
   *
   * It bounds every path that starts a peer session, not only `repair()`: the
   * tick and the follow-up window are the same look seen from elsewhere. Their
   * content-free `PENDING` reads keep their cadence; what the floor limits is how
   * often a conversation is actually opened and read.
   */
  const REPAIR_FLOOR_MS=20_000;
  /**
   * Minimum interval between attempts for one conversation whose look could not
   * start. `"blocked"` is not evidence — the look never issued its discovery —
   * so its floor is released and the request is retained. Without a second
   * bound that retention was itself the spin: the retained request was drained
   * straight from the blocked look's `finally`, so a still-blocked look started
   * another content-free `PENDING` read as fast as the transport answered
   * (tens to hundreds of milliseconds apart, in `PENDING`→`DISCOVER` pairs).
   *
   * The retry is deliberate rather than paced by the transport: above the
   * 180–247 ms round trip measured on the slowest device, so a blocked look
   * cannot set its own cadence, and well under both the 4 s tick and
   * `REPAIR_FLOOR_MS`, so a slot that frees is still picked up by the very next
   * tick instead of waiting out a whole floor.
   */
  const BLOCKED_RETRY_MS=1_500;
  const repairAt=new Map<string,number>();
  /** When each conversation's retained look last failed to start. */
  const blockedAt=new Map<string,number>();
  /** The last automatic session this conversation started, whichever path asked. */
  const launchAt=new Map<string,number>();
  /**
   * At most one look per conversation runs at a time, and at most one automatic
   * look per conversation starts inside the floor window.
   *
   * A burst asks for the same conversation from every pass, and a
   * PENDING+DISCOVER pair per call multiplies Data API traffic exactly when the
   * server is under load. A request that arrives while a look (or its follow-up
   * window) is running is remembered, not started; when the look ends the
   * remembered conversations are checked one at a time, without a second
   * follow-up window. The `[400, 1200]` windows are therefore never multiplied.
   *
   * An insertion-ordered set, not one slot: three threads admitted behind the
   * same look must all be looked at, and a single slot let the last one evict
   * the others. A conversation already looked at now is refused by its own
   * entry instead of being queued again.
   */
  let repairing=false;
  const queued=new Set<string>();
  /**
   * A look may run only while the owner is eligible: active and with a free
   * peer-session slot. A request that cannot look must be retained, not drained
   * as if it had: consuming its floor and recording its evidence would drop the
   * only chance this conversation had to fetch the body until its head changed.
   */
  const canLook=()=>!closed && ports.active() && jobs.size<2;
  function drainQueued(){
    if(repairing || !canLook())return;
    // Drain one admitted conversation per look, in admission order, and only
    // while a look can actually issue its reads. A conversation whose last look
    // could not start keeps its place but waits out its own retry interval, so
    // the conversations behind it are not held up by it and it does not re-ask
    // at the cadence of whatever drained the queue.
    const now=Date.now();
    for(const [id,at] of blockedAt)if(now-at>=BLOCKED_RETRY_MS)blockedAt.delete(id);
    for(const id of queued){
      if(blockedAt.has(id))continue;
      queued.delete(id);
      void runRepair(id,false);
      return;
    }
  }
  function runRepair(id:string,follow:boolean):Promise<void>{
    if(!canLook()){queued.add(id);return Promise.resolve();}
    repairing=true;
    // Consume the floor here, when the look actually starts. An admitted request
    // that waits for the running look must not lose its window before its own
    // read begins, and one that never starts must not consume it at all.
    repairAt.set(id,Date.now());
    // The look starts, so any retained retry interval is spent.
    blockedAt.delete(id);
    const work=(async()=>{
      const looked=await repairNow(id,true,true);
      if(looked==="blocked"){
        // Inactive or every session slot was taken before discovery: this is
        // not the look the evidence bought. Release the window and retain the
        // request so the next eligible tick or slot runs it — but behind its own
        // retry interval, so retaining it cannot become the spin it used to be.
        repairAt.delete(id);blockedAt.set(id,Date.now());queued.add(id);return;
      }
      if(looked==="failed"){
        // The read was attempted and did not complete. The window stays
        // consumed: the ordinary tick is the retry, not a spin against a
        // transport that is refusing every call.
        return;
      }
      if(follow)await followUp(id);
    })();
    return work.catch(()=>undefined).finally(()=>{
      repairing=false;
      if(closed){queued.clear();return;}
      drainQueued();
    });
  }
  function repair(conversationId:string){
    if(closed || !ports.active())return false;
    const id=uuid(conversationId);
    const now=Date.now();
    // Prune what no longer rate-limits, so the map only ever holds conversations
    // still inside their own window.
    for(const [key,at] of repairAt)if(now-at>=REPAIR_FLOOR_MS)repairAt.delete(key);
    if(repairAt.has(id))return false;
    // Inside the retry interval after a look that could not start: retain the
    // need behind the queue instead of issuing another `PENDING` at the cadence
    // the wakes arrive.
    const blocked=blockedAt.get(id);
    if(blocked!==undefined){
      if(now-blocked<BLOCKED_RETRY_MS){queued.add(id);return true;}
      blockedAt.delete(id);
    }
    // Admitted now or queued behind the running look / a full session cap; the
    // owner retains it and the poll/resume path drains it when eligible.
    if(repairing || !canLook()){queued.add(id);return true;}
    void runRepair(id,true);
    return true;
  }
  function schedule(){
    if(closed || !started || timer)return;
    timer=setTimeout(()=>{timer=null;void poll().finally(schedule);},4_000);
  }
  return {poll,repair,start(){if(closed)return;started=true;void poll().finally(schedule);},
    resume(){discoveryAt=0;if(started)void poll();},close};
}
