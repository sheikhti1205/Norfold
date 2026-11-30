/**
 * Behavioral probe for 20261130160000_web_wake_missing_preferences_opt_in.sql.
 *
 * The browser wake reader used to treat a MISSING notification_preferences row
 * as "push off" (and demanded messages=1 for CHAT_CONNECTED from that same
 * absent row). The table contract, the client mapper and the FCM lane all say
 * the opposite: an absent row is defaults-on, and only an explicit 0 suppresses.
 *
 * This script runs against a disposable loopback database that already has the
 * real migration chain applied and proves:
 *
 *   1. A recipient with NO notification_preferences row and a live web push
 *      subscription IS woken.
 *   2. The same recipient with push_enabled = 0 is NOT woken.
 *   3. With push_enabled = 1, messages = 0, a CHAT_CONNECTED wake is suppressed
 *      while a CHAT_REQUEST wake for the same recipient is still delivered, so
 *      only the messages gate is kind-scoped.
 *   4. With push_enabled = 1, messages = 1 the CHAT_CONNECTED wake is delivered.
 *   5. `authenticated` (not service_role) is still refused with 42501.
 *   6. Regression guard: no subscription row still excludes, and an expired
 *      wake still excludes — the fix widened only the preferences gate.
 *
 * Node builtins + psql only, like scripts/sql-behavior.mjs. Local loopback
 * database only: this is a platform stub, never hosted/JWT acceptance evidence.
 * Run on the migration chain applied by the job's earlier steps.
 *
 * Run: PGHOST=127.0.0.1 PGDATABASE=findback_sql_test PGUSER=postgres \
 *      node supabase/tests/verify_20261130160000_web_wake_missing_preferences_opt_in.mjs
 */
import { spawnSync } from "node:child_process";
import { assertLocalDatabase } from "../../scripts/sql-behavior.mjs";

const SENDER = "00000000-0000-4000-9a00-000000000001";
const SENDER2 = "00000000-0000-4000-9a00-000000000002";
const R1 = "00000000-0000-4000-9a00-000000000003"; // no prefs row
const R2 = "00000000-0000-4000-9a00-000000000004"; // push_enabled = 0
const R3 = "00000000-0000-4000-9a00-000000000005"; // push_enabled = 1, messages = 0
const R4 = "00000000-0000-4000-9a00-000000000006"; // push_enabled = 1, messages = 1
const R5 = "00000000-0000-4000-9a00-000000000007"; // no prefs row, no subscription
const R6 = "00000000-0000-4000-9a00-000000000008"; // no prefs row, expired wake

const CONV1 = "w4-web-prefs-no-row";
const CONV2 = "w4-web-prefs-push-off";
const CONV3 = "w4-web-prefs-messages-off-connected";
const CONV4 = "w4-web-prefs-messages-off-request";
const CONV5 = "w4-web-prefs-messages-on";
const CONV6 = "w4-web-prefs-no-subscription";
const CONV7 = "w4-web-prefs-expired";

const M1 = "00000000-0000-4000-9a01-000000000001";
const M2 = "00000000-0000-4000-9a01-000000000002";
const M3 = "00000000-0000-4000-9a01-000000000003";
const M4 = "00000000-0000-4000-9a01-000000000004";
const M5 = "00000000-0000-4000-9a01-000000000005";
const M6 = "00000000-0000-4000-9a01-000000000006";
const M7 = "00000000-0000-4000-9a01-000000000007";

const W1 = "w4-web-wake-no-row";
const W2 = "w4-web-wake-push-off";
const W3 = "w4-web-wake-messages-off-connected";
const W4 = "w4-web-wake-messages-off-request";
const W5 = "w4-web-wake-messages-on";
const W6 = "w4-web-wake-no-subscription";
const W7 = "w4-web-wake-expired";

const USERS = [SENDER, SENDER2, R1, R2, R3, R4, R5, R6];
const CONVERSATIONS = [CONV1, CONV2, CONV3, CONV4, CONV5, CONV6, CONV7];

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

/** Dollar-quoted SQL text literal. Values here are hex ids and short slugs. */
function sqlText(value) {
  return `$w4q$${value}$w4q$`;
}

/** How many rows the reader returns for one synthetic wake. */
function wakeCount(wakeId) {
  return scalar(`select count(*) from public.findback_web_push_wakes(200)
    where wake_id = ${sqlText(wakeId)};`);
}

assertLocalDatabase(process.env);

// --- arrange -------------------------------------------------------------
// Committed, so each later psql call sees the fixture. Every scenario gets its
// own conversation pair because the unordered (user_a, user_b) index is unique;
// R3 owns two pairs so it can carry both wake kinds under one preferences row.
run(`
delete from public.chat_conversations where id in (${CONVERSATIONS.map(sqlText).join(",")});
delete from public.web_push_subscriptions where user_id in (${USERS.map(sqlText).join(",")});
delete from public.notification_preferences where user_id in (${USERS.map(sqlText).join(",")});
delete from public.users where id in (${USERS.map(sqlText).join(",")});

insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (${sqlText(SENDER)},'w4_prefs_sender','w4_prefs_sender@example.invalid','+8801998600001',1,now(),now()),
 (${sqlText(SENDER2)},'w4_prefs_sender2','w4_prefs_sender2@example.invalid','+8801998600002',1,now(),now()),
 (${sqlText(R1)},'w4_prefs_no_row','w4_prefs_no_row@example.invalid','+8801998600003',1,now(),now()),
 (${sqlText(R2)},'w4_prefs_push_off','w4_prefs_push_off@example.invalid','+8801998600004',1,now(),now()),
 (${sqlText(R3)},'w4_prefs_messages_off','w4_prefs_messages_off@example.invalid','+8801998600005',1,now(),now()),
 (${sqlText(R4)},'w4_prefs_messages_on','w4_prefs_messages_on@example.invalid','+8801998600006',1,now(),now()),
 (${sqlText(R5)},'w4_prefs_no_sub','w4_prefs_no_sub@example.invalid','+8801998600007',1,now(),now()),
 (${sqlText(R6)},'w4_prefs_expired','w4_prefs_expired@example.invalid','+8801998600008',1,now(),now());

insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch) values
 (${sqlText(CONV1)},${sqlText(SENDER)},${sqlText(R1)},'CONNECTED',${sqlText(SENDER)},'w4-req-1','w4-conn-1'),
 (${sqlText(CONV2)},${sqlText(SENDER)},${sqlText(R2)},'CONNECTED',${sqlText(SENDER)},'w4-req-2','w4-conn-2'),
 (${sqlText(CONV3)},${sqlText(SENDER)},${sqlText(R3)},'CONNECTED',${sqlText(SENDER)},'w4-req-3','w4-conn-3'),
 (${sqlText(CONV4)},${sqlText(SENDER2)},${sqlText(R3)},'REQUEST',${sqlText(SENDER2)},'w4-req-4',null),
 (${sqlText(CONV5)},${sqlText(SENDER)},${sqlText(R4)},'CONNECTED',${sqlText(SENDER)},'w4-req-5','w4-conn-5'),
 (${sqlText(CONV6)},${sqlText(SENDER)},${sqlText(R5)},'CONNECTED',${sqlText(SENDER)},'w4-req-6','w4-conn-6'),
 (${sqlText(CONV7)},${sqlText(SENDER)},${sqlText(R6)},'CONNECTED',${sqlText(SENDER)},'w4-req-7','w4-conn-7');

insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 (${sqlText(CONV4)},${sqlText(R3)},'REQUEST','INCOMING','w4-req-4');

insert into public.chat_messages(id,conversation_id,sender_id,body,first_approach) values
 (${sqlText(M1)},${sqlText(CONV1)},${sqlText(SENDER)},'w4 no prefs row',false),
 (${sqlText(M2)},${sqlText(CONV2)},${sqlText(SENDER)},'w4 push off',false),
 (${sqlText(M3)},${sqlText(CONV3)},${sqlText(SENDER)},'w4 messages off',false),
 (${sqlText(M4)},${sqlText(CONV4)},${sqlText(SENDER2)},'w4 request messages off',true),
 (${sqlText(M5)},${sqlText(CONV5)},${sqlText(SENDER)},'w4 messages on',false),
 (${sqlText(M6)},${sqlText(CONV6)},${sqlText(SENDER)},'w4 no subscription',false),
 (${sqlText(M7)},${sqlText(CONV7)},${sqlText(SENDER)},'w4 expired',false);

-- Explicit wake rows first: the audience trigger below then finds them on
-- (message_id, recipient_id) and inserts nothing.
insert into public.chat_external_wakes(id,message_id,conversation_id,recipient_id,kind,request_epoch,connection_epoch,expires_at) values
 (${sqlText(W1)},${sqlText(M1)},${sqlText(CONV1)},${sqlText(R1)},'CHAT_CONNECTED',null,'w4-conn-1',clock_timestamp()+interval '1 hour'),
 (${sqlText(W2)},${sqlText(M2)},${sqlText(CONV2)},${sqlText(R2)},'CHAT_CONNECTED',null,'w4-conn-2',clock_timestamp()+interval '1 hour'),
 (${sqlText(W3)},${sqlText(M3)},${sqlText(CONV3)},${sqlText(R3)},'CHAT_CONNECTED',null,'w4-conn-3',clock_timestamp()+interval '1 hour'),
 (${sqlText(W4)},${sqlText(M4)},${sqlText(CONV4)},${sqlText(R3)},'CHAT_REQUEST','w4-req-4',null,clock_timestamp()+interval '1 hour'),
 (${sqlText(W5)},${sqlText(M5)},${sqlText(CONV5)},${sqlText(R4)},'CHAT_CONNECTED',null,'w4-conn-5',clock_timestamp()+interval '1 hour'),
 (${sqlText(W6)},${sqlText(M6)},${sqlText(CONV6)},${sqlText(R5)},'CHAT_CONNECTED',null,'w4-conn-6',clock_timestamp()+interval '1 hour'),
 (${sqlText(W7)},${sqlText(M7)},${sqlText(CONV7)},${sqlText(R6)},'CHAT_CONNECTED',null,'w4-conn-7',clock_timestamp()-interval '1 hour');

insert into public.chat_message_audience(message_id,user_id) values
 (${sqlText(M1)},${sqlText(R1)}),
 (${sqlText(M2)},${sqlText(R2)}),
 (${sqlText(M3)},${sqlText(R3)}),
 (${sqlText(M4)},${sqlText(R3)}),
 (${sqlText(M5)},${sqlText(R4)}),
 (${sqlText(M6)},${sqlText(R5)}),
 (${sqlText(M7)},${sqlText(R6)});

insert into public.web_push_subscriptions(user_id,endpoint,p256dh,auth) values
 (${sqlText(R1)},'https://push.example.invalid/w4/no-row','w4-p256dh-no-row-0000000000000000000000000000','w4-auth-no-row'),
 (${sqlText(R2)},'https://push.example.invalid/w4/push-off','w4-p256dh-push-off-000000000000000000000000','w4-auth-push-off'),
 (${sqlText(R3)},'https://push.example.invalid/w4/messages-off','w4-p256dh-messages-off-0000000000000000000','w4-auth-msg-off'),
 (${sqlText(R4)},'https://push.example.invalid/w4/messages-on','w4-p256dh-messages-on-000000000000000000000','w4-auth-msg-on'),
 (${sqlText(R6)},'https://push.example.invalid/w4/expired','w4-p256dh-expired-00000000000000000000000','w4-auth-expired');

-- Only the three explicit rows; R1/R5/R6 keep no preferences row at all.
insert into public.notification_preferences(user_id,push_enabled,messages,updated_at) values
 (${sqlText(R2)},0,1,'2026-11-30T00:00:00.000Z'),
 (${sqlText(R3)},1,0,'2026-11-30T00:00:00.000Z'),
 (${sqlText(R4)},1,1,'2026-11-30T00:00:00.000Z');
`);

// ---------------------------------------------------------------------------
// 1. Missing preferences row is defaults-on: the wake is delivered.
// ---------------------------------------------------------------------------
check("1. a recipient with no notification_preferences row is woken", wakeCount(W1), "1");

// ---------------------------------------------------------------------------
// 2. Explicit push_enabled = 0 still suppresses.
// ---------------------------------------------------------------------------
check("2. push_enabled = 0 excludes the wake", wakeCount(W2), "0");

// ---------------------------------------------------------------------------
// 3. messages = 0 gates only CHAT_CONNECTED; CHAT_REQUEST still gets through.
// ---------------------------------------------------------------------------
check("3a. messages = 0 excludes the CHAT_CONNECTED wake", wakeCount(W3), "0");
check("3b. messages = 0 leaves the CHAT_REQUEST wake for the same recipient", wakeCount(W4), "1");

// ---------------------------------------------------------------------------
// 4. messages = 1 (with push on) delivers the CHAT_CONNECTED wake.
// ---------------------------------------------------------------------------
check("4. push_enabled = 1, messages = 1 delivers the CHAT_CONNECTED wake", wakeCount(W5), "1");

// ---------------------------------------------------------------------------
// 5. The service-role-only revoke still holds for an authenticated caller.
// ---------------------------------------------------------------------------
const denied = run(`
begin;
set local role authenticated;
do $w4do$ declare v_code text; begin
 begin
  perform 1 from public.findback_web_push_wakes(50);
  v_code := 'ALLOWED';
 exception when others then
  v_code := sqlstate;
 end;
 perform set_config('w4.auth_code', v_code, true);
end $w4do$;
select current_setting('w4.auth_code');
commit;
`);
check("5. authenticated cannot execute findback_web_push_wakes", denied, "42501");

// ---------------------------------------------------------------------------
// 6. The fix widened only the preferences gate.
// ---------------------------------------------------------------------------
check("6a. a wake with no web_push_subscriptions row is still excluded", wakeCount(W6), "0");
check("6b. an expired wake is still excluded", wakeCount(W7), "0");

// --- cleanup -------------------------------------------------------------
// Conversations own messages, audience, member state and wakes; users then own
// subscriptions and preferences. Dependency order matters.
run(`
delete from public.chat_conversations where id in (${CONVERSATIONS.map(sqlText).join(",")});
delete from public.web_push_subscriptions where user_id in (${USERS.map(sqlText).join(",")});
delete from public.notification_preferences where user_id in (${USERS.map(sqlText).join(",")});
delete from public.users where id in (${USERS.map(sqlText).join(",")});
`);

if (process.exitCode) console.error("web wake missing preferences: FAILED");
else console.log("web wake missing preferences: PASS");
