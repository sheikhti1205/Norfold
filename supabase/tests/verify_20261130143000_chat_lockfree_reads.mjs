/**
 * Two-connection regression for 20261130143000_chat_lockfree_reads.sql.
 *
 * The single-transaction probe files cannot express this. The defect and its
 * fix are about a HELD-OPEN send and an INDEPENDENT read, which needs two live
 * sessions. What this script proves against a disposable loopback database that
 * has the real migration chain applied:
 *
 *   1. Repeated HEAD / CONVERSATION_SYNC / CONVERSATION_FOLLOW calls agree on
 *      the position-zero head and WRITE NOTHING (the chat_conversation_heads
 *      row count for the account is unchanged, and stays zero).
 *   2. A first SEND held open in a second connection does NOT stop an
 *      independent FOLLOW: the reader returns the old empty prefix (position 0,
 *      no entries) while the sender still holds the conversation row lock.
 *   3. After that SEND commits, a second SEND on the OLD head is refused
 *      (SQLSTATE 40001) and writes no message.
 *   4. A final FOLLOW returns exactly positions 1-2 under the ORIGINAL stream
 *      id the zero head reported.
 *   5. A head row that already carries a stored stream id keeps it through HEAD
 *      and SEND, while a conversation with no head row still reports the
 *      deterministic zero id.
 *
 * Node builtins + psql only, like scripts/sql-behavior.mjs. Local loopback
 * database only: this is a platform stub, never hosted/JWT acceptance evidence.
 *
 * Run: PGHOST=127.0.0.1 PGDATABASE=findback_sql_test PGUSER=postgres \
 *      node supabase/tests/verify_20261130143000_chat_lockfree_reads.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { assertLocalDatabase } from "../../scripts/sql-behavior.mjs";

const A = "00000000-0000-4000-9987-000000000001";
const B = "00000000-0000-4000-9987-000000000002";
const C = "00000000-0000-4000-9987-000000000003";
const DEV_A = "00000000-0000-4000-9988-000000000001";
const DEV_B = "00000000-0000-4000-9988-000000000002";
const DEV_C = "00000000-0000-4000-9988-000000000003";
const CONV = "w3-lockfree-connected";
const CONV_LEGACY = "w3-lockfree-legacy";
const CONV_DERIVED = "w3-lockfree-derived";
const LEGACY_STREAM = "11111111-1111-4111-8111-111111111111";
const M1 = "00000000-0000-4000-9989-000000000001";
const M2 = "00000000-0000-4000-9989-000000000002";
const M3 = "00000000-0000-4000-9989-000000000003";
const M4 = "00000000-0000-4000-9989-000000000004";
const HOLD_SECONDS = 15;

const psql = process.env.PSQL ?? "psql";

function env(extra = {}) {
  return { ...process.env, ...extra };
}

/** One psql run; never throws on a non-zero exit so a refusal can be asserted. */
function runResult(sql, { extraEnv = {} } = {}) {
  const result = spawnSync(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: sql,
    encoding: "utf8",
    env: env(extraEnv),
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: (result.stdout ?? "").trim(), stderr: result.stderr ?? "" };
}

/** One psql run; throws on a non-zero exit. */
function run(sql, opts) {
  const result = runResult(sql, opts);
  if (result.status !== 0) throw new Error(`psql failed (exit ${result.status})\n${result.stderr}`);
  return result.stdout;
}

function scalar(sql) {
  const rows = run(sql).split("\n").map((line) => line.trim()).filter(Boolean);
  if (rows.length !== 1) throw new Error(`expected one row, got:\n${rows.join("\n")}`);
  return rows[0];
}

function check(label, actual, expected) {
  if (actual !== expected) {
    console.error(`FAIL ${label}: expected ${expected}, got ${actual}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${label}`);
  }
}

/** Dollar-quoted SQL text literal. Values here are hex ids, a slug and JSON. */
function sqlText(value) {
  return `$w3q$${value}$w3q$`;
}

/** Set the JWT claim the auth.uid()/auth.jwt() owners read, transaction-local. */
function claimBlock(user, device) {
  return `
do $w3do$ begin
 perform set_config('request.jwt.claim.sub', ${sqlText(user)}, true);
 perform set_config('request.jwt.claims', ${sqlText(JSON.stringify({ session_id: device }))}, true);
end $w3do$;`;
}

/** Run one exchange action as `authenticated` and parse its JSON result. */
function exchange(user, device, action, args) {
  const out = run(`
begin;
set local role authenticated;
${claimBlock(user, device)}
select public.findback_chat_exchange(${sqlText(user)}, ${sqlText(device)}, ${sqlText(action)},
 ${sqlText(JSON.stringify(args))}::jsonb)::text;
commit;
`);
  return JSON.parse(out);
}

const headArgs = { conversationId: CONV };
const followArgs = { conversationId: CONV, afterPosition: 0 };

function headCount() {
  return scalar(`select count(*) from public.chat_conversation_heads
    where user_id=${sqlText(A)} and conversation_id=${sqlText(CONV)};`);
}

assertLocalDatabase(process.env);

// --- arrange -------------------------------------------------------------
// Committed, so the reader and the sender see each other's state. No head row
// exists: the zero-head path is the one under test.
run(`
delete from public.chat_conversations where id in (${sqlText(CONV)},${sqlText(CONV_LEGACY)},${sqlText(CONV_DERIVED)});
delete from public.chat_devices where user_id in (${sqlText(A)},${sqlText(B)},${sqlText(C)});
delete from public.users where id in (${sqlText(A)},${sqlText(B)},${sqlText(C)});
insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (${sqlText(A)},'w3_lock_a','w3_lock_a@example.invalid','+8801998700001',1,now(),now()),
 (${sqlText(B)},'w3_lock_b','w3_lock_b@example.invalid','+8801998700002',1,now(),now());
insert into public.chat_devices(user_id,device_id,platform) values
 (${sqlText(A)},${sqlText(DEV_A)},'web'),
 (${sqlText(B)},${sqlText(DEV_B)},'web');
insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch)
 values (${sqlText(CONV)},${sqlText(A)},${sqlText(B)},'CONNECTED',${sqlText(A)},
  'w3-lockfree-request','w3-lockfree-connection');
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 (${sqlText(CONV)},${sqlText(A)},'CONNECTED','NONE',null),
 (${sqlText(CONV)},${sqlText(B)},'CONNECTED','NONE',null);
`);

// ---------------------------------------------------------------------------
// 1. Repeated HEAD / SYNC / FOLLOW agree on the zero head and write nothing.
// ---------------------------------------------------------------------------
const headsBefore = headCount();
check("the fixture starts without a head row", headsBefore, "0");

const reads = JSON.parse(run(`
begin;
set local role authenticated;
${claimBlock(A, DEV_A)}
do $w3do$ begin
 perform set_config('w3.read0', public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
  'HEAD', ${sqlText(JSON.stringify(headArgs))}::jsonb)::text, true);
end $w3do$;
select jsonb_build_object(
 'head0', current_setting('w3.read0')::jsonb,
 'head1', public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
  'HEAD', ${sqlText(JSON.stringify(headArgs))}::jsonb),
 'sync', public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
  'CONVERSATION_SYNC', jsonb_build_object('head', current_setting('w3.read0')::jsonb, 'afterPosition', 0)),
 'follow', public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
  'CONVERSATION_FOLLOW', ${sqlText(JSON.stringify(followArgs))}::jsonb)
)::text;
commit;
`));

const headsAfter = headCount();
const zeroHead = reads.head0;
const withoutTime = (head) => {
  const copy = { ...head };
  delete copy.serverTime;
  return JSON.stringify(copy);
};

check("HEAD reports position zero for an unwritten head", String(zeroHead.position), "0");
check("repeated HEAD agrees on the zero head", withoutTime(reads.head1), withoutTime(zeroHead));
check("FOLLOW agrees on the zero head", withoutTime(reads.follow.head), withoutTime(zeroHead));
check("SYNC returns an empty prefix", JSON.stringify(reads.sync.entries), "[]");
check("FOLLOW returns an empty prefix", JSON.stringify(reads.follow.entries), "[]");
check("FOLLOW reports throughPosition zero", String(reads.follow.throughPosition), "0");
check("the reads wrote no head row", headsAfter, headsBefore);

// SYNC only echoes the caller's object, so comparing it to that object proves
// nothing. Prove the revalidation it does perform: a head the server does not
// hold is refused with 40001 instead of being echoed.
const staleSync = run(`
begin;
set local role authenticated;
${claimBlock(A, DEV_A)}
do $w3do$ declare v_code text; begin
 begin
  perform public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)}, 'CONVERSATION_SYNC',
   ${sqlText(JSON.stringify({ head: { ...zeroHead, position: 1, messageHead: 1, stateHead: 1 }, afterPosition: 0 }))}::jsonb);
  v_code:='ACCEPTED';
 exception when others then
  v_code:=sqlstate;
 end;
 perform set_config('w3.sync', v_code, true);
end $w3do$;
select current_setting('w3.sync');
commit;
`);
check("SYNC refuses a head it does not hold", staleSync, "40001");

// ---------------------------------------------------------------------------
// 2. A held-open SEND does not stop an independent FOLLOW.
// ---------------------------------------------------------------------------
const send1 = {
  conversationId: CONV,
  recipientId: B,
  messageId: M1,
  body: "w3 first",
  messageType: "TEXT",
  expectedEpoch: zeroHead.epoch,
  expectedHead: zeroHead,
};

const sender = spawn(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
  env: env({ PGAPPNAME: "findback-w3-send" }),
  stdio: ["pipe", "pipe", "pipe"],
});
let senderOut = "", senderErr = "";
sender.stdout.on("data", (chunk) => { senderOut += chunk; });
sender.stderr.on("data", (chunk) => { senderErr += chunk; });
const senderExit = new Promise((resolve) => sender.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0))));

sender.stdin.end(`
set statement_timeout='30s';
begin;
set local role authenticated;
${claimBlock(A, DEV_A)}
select public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
 'SEND', ${sqlText(JSON.stringify(send1))}::jsonb)::text;
select pg_sleep(${HOLD_SECONDS});
commit;
`);

// Wait until the sender is inside pg_sleep: at that moment its SEND has
// executed and it holds the conversation row lock to commit.
const deadline = Date.now() + 20_000;
let holding = false;
while (Date.now() < deadline) {
  const n = scalar(`
select count(*) from pg_stat_activity
 where application_name = 'findback-w3-send' and wait_event = 'PgSleep';
`);
  if (n === "1") { holding = true; break; }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
if (!holding) {
  sender.kill("SIGTERM");
  throw new Error(`the held-open SEND never reached the lock-holding sleep\n${senderErr}\n${senderOut}`);
}

let during = null, duringError = null;
try {
  during = JSON.parse(run(`
set statement_timeout='3s';
begin;
set local role authenticated;
${claimBlock(A, DEV_A)}
select public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
 'CONVERSATION_FOLLOW', ${sqlText(JSON.stringify(followArgs))}::jsonb)::text;
commit;
`));
} catch (error) {
  duringError = error;
}

const senderCode = await senderExit;
if (senderCode !== 0) {
  throw new Error(`the held-open SEND failed (exit ${senderCode})\n${senderErr}\n${senderOut}`);
}

check("the held-open SEND committed its message",
  scalar(`select count(*) from public.chat_messages
    where id=${sqlText(M1)} and conversation_id=${sqlText(CONV)} and sender_id=${sqlText(A)};`), "1");
check("an independent FOLLOW returns while the SEND is uncommitted",
  duringError === null ? "returned" : "blocked", "returned");
if (during !== null) {
  check("the concurrent FOLLOW reports the old empty position", String(during.head.position), "0");
  check("the concurrent FOLLOW reports an empty prefix", JSON.stringify(during.entries), "[]");
  check("the concurrent FOLLOW keeps the zero stream id", during.head.streamId, zeroHead.streamId);
}

// ---------------------------------------------------------------------------
// 3. After the commit, a second SEND on the old head is refused.
// ---------------------------------------------------------------------------
const headAt1 = exchange(A, DEV_A, "HEAD", headArgs);
check("the committed SEND advanced the head to one", String(headAt1.position), "1");
check("the first send persisted the zero-head stream id", headAt1.streamId, zeroHead.streamId);

const send2 = {
  conversationId: CONV,
  recipientId: B,
  messageId: M2,
  body: "w3 stale",
  messageType: "TEXT",
  expectedEpoch: zeroHead.epoch,
  expectedHead: zeroHead,
};

const refused = run(`
begin;
set local role authenticated;
${claimBlock(A, DEV_A)}
do $w3do$ declare v_code text; begin
 begin
  perform public.findback_chat_exchange(${sqlText(A)}, ${sqlText(DEV_A)},
   'SEND', ${sqlText(JSON.stringify(send2))}::jsonb);
  v_code:='ACCEPTED';
 exception when others then
  v_code:=sqlstate;
 end;
 perform set_config('w3.send2', v_code, true);
end $w3do$;
select current_setting('w3.send2');
commit;
`);
check("a second SEND on the old head is refused", refused, "40001");
check("the refused SEND wrote no message",
  scalar(`select count(*) from public.chat_messages where id=${sqlText(M2)};`), "0");

// ---------------------------------------------------------------------------
// 4. A final FOLLOW returns exactly positions 1-2 under the original stream id.
// ---------------------------------------------------------------------------
const headAt1b = exchange(A, DEV_A, "HEAD", headArgs);
const send3 = {
  conversationId: CONV,
  recipientId: B,
  messageId: M3,
  body: "w3 third",
  messageType: "TEXT",
  expectedEpoch: headAt1b.epoch,
  expectedHead: headAt1b,
};
const accepted3 = exchange(A, DEV_A, "SEND", send3);
check("a SEND on the new head is accepted", accepted3, M3);

const final = exchange(A, DEV_A, "CONVERSATION_FOLLOW", followArgs);
check("the final FOLLOW returns two entries", String(final.entries.length), "2");
check("the final FOLLOW starts at position one", String(final.entries[0]?.position), "1");
check("the final FOLLOW ends at position two", String(final.entries[1]?.position), "2");
check("the final FOLLOW reaches the head", String(final.throughPosition), "2");
check("the final FOLLOW keeps the original stream id", final.head.streamId, zeroHead.streamId);

// ---------------------------------------------------------------------------
// 5. A stored stream id survives; only a missing one is derived.
// ---------------------------------------------------------------------------
// A restore or import inserts head rows with their stored ids. Seed one through
// the trigger with an explicit value, on a pair (A,C) the unique unordered pair
// index does not already use. CONV_DERIVED (B,C) has no head row.
const legacyDerived = scalar(`
select public.findback_chat_zero_stream_id(${sqlText(A)},${sqlText(CONV_LEGACY)});`);
const derivedExpected = scalar(`
select public.findback_chat_zero_stream_id(${sqlText(B)},${sqlText(CONV_DERIVED)});`);

run(`
insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (${sqlText(C)},'w3_lock_c','w3_lock_c@example.invalid','+8801998700003',1,now(),now());
insert into public.chat_devices(user_id,device_id,platform) values
 (${sqlText(C)},${sqlText(DEV_C)},'web');
insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch) values
 (${sqlText(CONV_LEGACY)},${sqlText(A)},${sqlText(C)},'CONNECTED',${sqlText(A)},'w3-legacy-request','w3-legacy-connection'),
 (${sqlText(CONV_DERIVED)},${sqlText(B)},${sqlText(C)},'CONNECTED',${sqlText(B)},'w3-derived-request','w3-derived-connection');
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 (${sqlText(CONV_LEGACY)},${sqlText(A)},'CONNECTED','NONE',null),
 (${sqlText(CONV_LEGACY)},${sqlText(C)},'CONNECTED','NONE',null),
 (${sqlText(CONV_DERIVED)},${sqlText(B)},'CONNECTED','NONE',null),
 (${sqlText(CONV_DERIVED)},${sqlText(C)},'CONNECTED','NONE',null);
-- Explicit non-derived id: the trigger must keep it, not overwrite it.
insert into public.chat_conversation_heads(user_id,conversation_id,stream_id)
 values (${sqlText(A)},${sqlText(CONV_LEGACY)},${sqlText(LEGACY_STREAM)});
`);

const legacyHead = exchange(A, DEV_A, "HEAD", { conversationId: CONV_LEGACY });
check("a stored head keeps its stream id", legacyHead.streamId, LEGACY_STREAM);
check("the stored id is not the derived zero id",
  legacyHead.streamId === legacyDerived ? "derived" : "stored", "stored");

const legacySend = {
  conversationId: CONV_LEGACY,
  recipientId: C,
  messageId: M4,
  body: "w3 legacy",
  messageType: "TEXT",
  expectedEpoch: legacyHead.epoch,
  expectedHead: legacyHead,
};
check("a SEND on a stored head is accepted", exchange(A, DEV_A, "SEND", legacySend), M4);
const legacyHeadAfter = exchange(A, DEV_A, "HEAD", { conversationId: CONV_LEGACY });
check("a SEND preserves the stored stream id", legacyHeadAfter.streamId, LEGACY_STREAM);
check("the SEND advanced the stored head", String(legacyHeadAfter.position), "1");

const derivedHead = exchange(B, DEV_B, "HEAD", { conversationId: CONV_DERIVED });
check("a missing head reports the derived stream id", derivedHead.streamId, derivedExpected);
check("the derived id has the zero-head shape",
  /^z[0-9a-f]{64}$/.test(derivedHead.streamId) ? "shape" : derivedHead.streamId, "shape");
check("the derived id differs from the stored id",
  derivedHead.streamId === LEGACY_STREAM ? "same" : "different", "different");
check("the derived read wrote no head row",
  scalar(`select count(*) from public.chat_conversation_heads
    where user_id=${sqlText(B)} and conversation_id=${sqlText(CONV_DERIVED)};`), "0");

// --- cleanup -------------------------------------------------------------
// Dependency order matters: the conversation owns messages/mailbox/audience,
// then devices, then the accounts (whose cascades clear heads and the log).
run(`
delete from public.chat_conversations where id in (${sqlText(CONV)},${sqlText(CONV_LEGACY)},${sqlText(CONV_DERIVED)});
delete from public.chat_devices where user_id in (${sqlText(A)},${sqlText(B)},${sqlText(C)});
delete from public.users where id in (${sqlText(A)},${sqlText(B)},${sqlText(C)});
`);

if (process.exitCode) console.error("lock-free chat reads: FAILED");
else console.log("lock-free chat reads: PASS");
