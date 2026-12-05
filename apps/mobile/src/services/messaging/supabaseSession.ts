import { fetchSupabaseFunction, getSupabase, getSupabaseBackendUrl } from "../supabaseClient";
import type { MessagingHistory, MessagingScope } from "./history";
import { createMessagingSession } from "./session";
import { createMediaTransport } from "./mediaTransport";
import { uuid } from "./validation";
import { kickChatWake } from "./chatWake";
import { createDeviceEnrollment } from "./deviceEnrollment";
import { currentDeviceLabel } from "../deviceLabel";
import { openWebDeviceIdentity } from "./webDeviceIdentity";
import { openAndroidDeviceIdentity } from "./androidDeviceIdentity";
import type { HistoryCandidate } from "./peerHistory";

/** Shares the caller's lifetime; does not create another session or scheduler. */
export function createSupabaseMediaTransport(scope: MessagingScope, signal: AbortSignal,
  prepare?: (signal?: AbortSignal) => Promise<void>) {
  const accountId = uuid(scope.accountId);
  const transport = createMediaTransport(scope, signal, {
    // Enrollment/admission is shared and idempotent, but this request's own wait
    // for it is bounded: an unbounded wait would outlive the upload's deadline
    // and leave its claim leased in `UPLOADING` with no request on the wire.
    request: async (input) => { await prepare?.(input.signal); return fetchSupabaseFunction("chat-media", accountId, input); },
    rpc: async ({ name, args, signal: requestSignal }) => {
      await prepare?.(requestSignal);
      const { data, error } = await getSupabase().rpc(name, args).abortSignal(requestSignal);
      if (error) throw new Error("Photo could not sync. Try again.");
      return data;
    },
  });
  return { ...transport, async upload(...args: Parameters<typeof transport.upload>) {
    await transport.upload(...args);
    // The validated upload response follows the server attachment commit. The
    // earlier parent SEND kick cannot dispatch a wake that did not exist yet.
    if (!signal.aborted) kickChatWake(accountId, args[0].messageId);
  } };
}

/** Uses the canonical auth SDK; server checks the captured account on every RPC. */
export function createSupabaseMessagingSession(identity: MessagingScope, history: MessagingHistory,
  context: { sessionId: string | null | undefined; platform: "web" | "android" }) {
  const scope = Object.freeze({ accountId: uuid(identity.accountId), deviceId: uuid(identity.deviceId) });
  const owner = Object.freeze({ sessionId: context.sessionId, platform: context.platform });
  let enrollment: ReturnType<typeof createDeviceEnrollment> | undefined;
  const admission = async (signal: AbortSignal) => {
    const sessionId = uuid(owner.sessionId as string);
    enrollment ??= createDeviceEnrollment({ ...scope, backendUrl: getSupabaseBackendUrl(), sessionId }, signal, {
      openIdentity: () => {
        const open = owner.platform === "android" ? openAndroidDeviceIdentity : openWebDeviceIdentity;
        return open({ ...scope, backendUrl: getSupabaseBackendUrl() });
      },
      challenge: async publicKey => {
        const { data, error } = await getSupabase().rpc("norfold_device_enrollment_challenge", {
          p_device_id: scope.deviceId, p_public_key: publicKey,
          // A specific default ("Chrome on Windows", "Pixel 7") is what makes
          // two installations distinguishable in Devices. The reader can rename
          // either one later.
          p_name: currentDeviceLabel(owner.platform), p_platform: owner.platform,
        }).abortSignal(signal);
        if (error) throw new Error("Device could not connect"); return data;
      },
      commit: async (challengeId, signature) => {
        const body = new TextEncoder().encode(JSON.stringify({ challengeId, signature })).buffer;
        const response = await fetchSupabaseFunction("device-enroll", scope.accountId, {
          method: "POST", signal, headers: { "content-type": "application/json" }, body,
        });
        if (!response.ok) throw new Error("Device could not connect");
        const result = await response.json() as { device?: unknown };
        return result.device;
      },
    });
    await enrollment.ready();
  };
  const session = createMessagingSession(scope, history, async ({ accountId, deviceId, action, args, signal }) => {
    const sdk = getSupabase();
    const request = action === "MUTE"
      ? sdk.rpc("norfold_chat_set_muted", { p_account_id: accountId, p_device_id: deviceId,
          p_conversation_id: args.conversationId, p_muted: args.muted })
      : action === "PIN"
      ? sdk.rpc("norfold_chat_set_pin", { p_account_id: accountId, p_device_id: deviceId,
          p_conversation_id: args.conversationId, p_message_id: args.messageId, p_pinned: args.pinned })
      : action === "RECEIPT_VIEW"
      ? sdk.rpc("norfold_chat_receipt_view", { p_account_id: accountId, p_device_id: deviceId,
          p_conversation_id: args.conversationId, p_message_ids: args.messageIds })
      : action === "RECEIPT_OBSERVE"
        ? sdk.rpc("norfold_chat_receipt_observe", { p_account_id: accountId, p_device_id: deviceId,
            p_conversation_id: args.conversationId, p_context: args.context, p_message_id: args.messageId })
        // One device-scoped cursor settles a caught-up page. The server keeps the
        // greatest position, so a retry or a duplicate cannot lower or scatter
        // it; the legacy per-row acknowledgement remains callable for installed
        // clients, but this client never sends a row list here.
        : action === "ACK_CONVERSATION"
        ? sdk.rpc("norfold_chat_ack_conversation", { p_device_id: deviceId,
            p_conversation_id: args.conversationId, p_applied_through: args.appliedThrough })
        : sdk.rpc("norfold_chat_exchange", {
            p_account_id: accountId, p_device_id: deviceId, p_action: action, p_args: args,
          });
    const { data, error, status } = await request.abortSignal(signal);
    if (error) throw Object.assign(new Error("Chat could not sync. Try again."), {
      code: error.code, serverMessage: error.message, details: error.details, status,
    });
    // The message is accepted server-side: wake the recipient's devices now
    // instead of waiting for the scheduled dispatch lane. Never awaited and
    // never allowed to fail this send.
    if (action === "SEND" && typeof args.messageId === "string") kickChatWake(accountId, args.messageId);
    return data;
  }, (mediaScope, signal) => createSupabaseMediaTransport(mediaScope, signal, (mediaSignal) => session.prepare(mediaSignal)), admission);
  const peerRpc = async (action: string, args: Record<string,unknown>, signal: AbortSignal) => {
    await session.prepare();signal.throwIfAborted();session.signal.throwIfAborted();
    const {data,error}=await getSupabase().rpc("norfold_history_peer",{p_action:action,p_args:args}).abortSignal(signal);
    signal.throwIfAborted();session.signal.throwIfAborted();
    if(error)throw new Error("Peer could not connect");return data;
  };
  return {...session,peerRpc,
    async peerAuthority(sessionId: string,candidates: HistoryCandidate[],signal: AbortSignal) {
      await session.prepare();signal.throwIfAborted();session.signal.throwIfAborted();
      const {data,error}=await getSupabase().rpc("norfold_peer_history_authority",{p_session_id:sessionId,p_candidates:candidates}).abortSignal(signal);
      signal.throwIfAborted();session.signal.throwIfAborted();
      if(error)throw new Error("History could not sync");return data;
    },
    async signPeer(input: Parameters<ReturnType<typeof createDeviceEnrollment>["signPeer"]>[0],signal: AbortSignal) {
      await session.prepare();signal.throwIfAborted();
      const result=await enrollment!.signPeer(input);signal.throwIfAborted();return result;
    },
  };
}
