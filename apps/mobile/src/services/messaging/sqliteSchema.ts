/**
 * Android/SQLite local history schema for human messaging (R3 §7, §8, §9, §10).
 *
 * This module is pure SQL text plus a driver-neutral statement map. It contains no
 * driver import, so the mobile bundle never pulls a Node-only SQLite binding. The
 * adapter in `sqliteHistory.ts` takes an injected driver; the Android Capacitor
 * plugin is a thin transport driver, and host tests use a real SQLite engine.
 *
 * Durability: `synchronous = FULL` with WAL is the strictest useful SQLite setting,
 * but it is still a filesystem/OS promise, not measured power-loss proof. The
 * adapter verifies the pragmas actually took effect and rejects a non-file-backed
 * connection before it can issue a persistence receipt.
 */

/**
 * v4: `tombstones` binds the recipient as well as the conversation and author, so
 * a wrong-recipient unsend can no longer erase an unrelated message id. v1–v3
 * files are migrated additively; rows written before v4 keep a NULL recipient and
 * are validated on the fields they actually carry.
 *
 * v5: `messages.body` admits the empty string, because an image-only message has
 * no caption. The old CHECK (`length(body) between 1 and 100000`) cannot be
 * altered in place, so v5 rebuilds the table with SQLite's documented procedure
 * and proves the copy is exact before dropping the original.
 *
 * v6: `media_attachments` holds chat attachment metadata. Purely additive — the
 * table and its unique index are created only if absent, so a v5 file keeps every
 * row and a fresh file ends with byte-identical DDL. The bytes themselves are
 * never stored here: the SQLite bridge cannot carry binary, so they live in the
 * `mediaBytes` IndexedDB store on every platform. This row is the claim that a
 * verified byte entry exists, and the write order (bytes, then row) is what makes
 * that claim true.
 *
 * v7: `messages.message_type` records the authoritative classification, so a
 * legacy row is never guessed to be TEXT from its body.
 *
 * v8: `outbox.expected_epoch` stores the relationship boundary each queued send
 * observed. The server refuses a send/accept whose boundary is stale, so the
 * epoch must survive a restart with the queued intent rather than be re-read at
 * flush time. Purely additive: an existing outbox gains the column and every
 * queued row keeps its lease, attempts and status.
 *
 * v9: `messages` admits the `LOCATION` classification and the two bounded
 * capabilities behind it — a live report reference on a TEXT message and one
 * static coordinate set on a LOCATION message. SQLite cannot alter a CHECK in
 * place, so this is the same proven table rebuild as v5; existing rows keep
 * their classification and gain NULL payload columns.
 */
// v10 fences executables which cannot honor local conversation checkpoints.
// Checkpoints use existing scoped messaging_meta rows; they are never portable.
// v12 adds `reply_to_id`: the id of the message this one answers. Nullable and
// additive, so an existing file gains the column and every stored message keeps
// its exact current shape.
// v13 adds the local hidden `unsent_holds` copy. It is a separate table so no
// existing read can render it, and it is excluded from snapshots by construction.
// v14 persists local enqueue order; legacy rows use their best available rowid.
// v15 adds the outbox `accepted` marker: the server acknowledged this exact
// message id and only its authoritative echo remains. Additive, so a pending row
// keeps its lease, attempts and status unchanged.
export const MESSAGING_SQLITE_SCHEMA_VERSION = 15;

/**
 * The v5 `messages` body CHECK, recognised in `sqlite_master`.
 *
 * The rebuild is triggered when this text is ABSENT, not when the old text is
 * present. That direction is deliberate: a whitespace or casing change in some
 * future build's DDL would make a positive match silently skip the migration and
 * leave a file stamped v5 that still rejects `''`. Absence is the safe default,
 * and re-running the rebuild on an already-correct table is harmless — the copy
 * is proven exact and nothing is dropped until it is.
 */
export const MESSAGES_V5_BODY_CHECK = "length(body) <= 100000";

/**
 * The v9 `messages` classification CHECK, recognised in `sqlite_master` for the
 * same reason as the v5 marker: absence triggers the rebuild, so a formatting
 * change in a future build can never leave a stamped file that rejects
 * `LOCATION`.
 */
export const MESSAGES_V9_TYPE_CHECK = "'TEXT','MEDIA','LOCATION'";

/**
 * The v11 classification CHECK. A voice note is a real message classification,
 * not a MEDIA row with a caption, so it must be admitted by the table itself.
 */
export const MESSAGES_V11_TYPE_CHECK = "'TEXT','MEDIA','LOCATION','VOICE'";

/**
 * The v11 attachment MIME marker. Audio rides the same verified attachment row
 * as a photo; only the container allowlist and the stored duration differ.
 */
export const MEDIA_V11_MIME_CHECK = "'audio/webm','audio/mp4'";

export const MESSAGING_SQLITE_PRAGMAS = [
  "pragma journal_mode = wal",
  "pragma synchronous = full",
  "pragma foreign_keys = on",
  "pragma busy_timeout = 5000",
] as const;

/**
 * Read back after the pragmas. Issuing a pragma is not proof it applied: SQLite
 * returns the previous journal mode when the change fails, and an in-memory
 * database can never enter WAL.
 */
export const MESSAGING_SQLITE_DURABILITY_CHECKS = {
  journalMode: "pragma journal_mode",
  synchronous: "pragma synchronous",
  foreignKeys: "pragma foreign_keys",
} as const;

/** Same lowercase UUID shape as validation.uuid; SQL protects non-TS writers. */
function uuidCheck(column: string): string {
  return `typeof(${column}) = 'text' and length(${column}) = 36
    and substr(${column}, 9, 1) = '-' and substr(${column}, 14, 1) = '-'
    and substr(${column}, 19, 1) = '-' and substr(${column}, 24, 1) = '-'
    and length(replace(${column}, '-', '')) = 32
    and replace(${column}, '-', '') not glob '*[^0-9a-f]*'
    and substr(${column}, 15, 1) between '1' and '8'
    and substr(${column}, 20, 1) in ('8','9','a','b')`;
}

export const MESSAGING_SQLITE_SCHEMA = [
  `create table if not exists messaging_meta (
    key text primary key,
    value text not null
  )`,
  `create table if not exists conversations (
    id text primary key,
    last_sequence integer not null default 0,
    created_at integer not null,
    updated_at integer not null
  )`,
  // v9 payloads are bounded capabilities: a live report reference or explicit
  // location coordinates. v5 permits an empty image caption within the body bound.
  // Keep documentation outside SQL: the Android transport rejects SQL comments.
  `create table if not exists messages (
    id text primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    author_id text not null,
    recipient_id text not null,
    body text,
    message_type text check (message_type in ('TEXT','MEDIA','LOCATION','VOICE')),
    context_report_id text,
    reply_to_id text,
    location_lat real,
    location_lng real,
    location_accuracy_m real,
    server_event_id text,
    server_sequence integer,
    created_at integer not null,
    enqueue_order integer,
    unsent_at integer,
    check (author_id <> recipient_id),
    check (body is null or length(body) <= 100000),
    check (context_report_id is null or message_type = 'TEXT'),
    check ((location_lat is null and location_lng is null and location_accuracy_m is null)
      or (message_type = 'LOCATION' and location_lat is not null and location_lng is not null and location_lat between -90 and 90
        and location_lng between -180 and 180
        and (location_accuracy_m is null or (location_accuracy_m > 0 and location_accuracy_m <= 100000)))),
    check ((server_event_id is null) = (server_sequence is null)),
    unique (conversation_id, server_sequence)
  )`,
  // One authoritative event may identify exactly one stored message.
  `create unique index if not exists ux_messages_event
    on messages(server_event_id) where server_event_id is not null`,
  `create index if not exists ix_messages_conversation
    on messages(conversation_id, server_sequence)`,
  // Covers the reply rule in MESSAGE_COLUMNS: the peer's highest position for a
  // conversation is one index seek instead of a scan that dereferences each row.
  `create index if not exists ix_messages_conversation_author
    on messages(conversation_id, author_id, server_sequence)`,
  // v8 retains the enqueue-time boundary; only pre-v8 rows may have a NULL epoch,
  // which the server refuses rather than guessing a new relationship boundary.
  // v15 adds `accepted`: this device saw the server accept the id, and only the
  // authoritative echo remains. It is never a server timestamp.
  `create table if not exists outbox (
    message_id text primary key references messages(id) on delete cascade,
    status text not null check (status in ('QUEUED','SENDING','FAILED')),
    attempts integer not null default 0,
    token text,
    lease_until integer,
    expected_epoch text,
    accepted integer not null default 0,
    check ((status = 'SENDING') = (token is not null and lease_until is not null))
  )`,
  // Identity of every applied envelope, validated before any receipt or ACK.
  `create table if not exists mailbox_seen (
    mailbox_id text primary key,
    event_id text not null,
    message_id text not null,
    sequence integer not null,
    applied_at integer not null
  )`,
  `create table if not exists tombstones (
    message_id text primary key,
    conversation_id text not null,
    recipient_id text,
    unsent_at integer not null,
    unsent_by text not null
  )`,
  // v13: the local-only retained copy of an unsent message. Deliberately a
  // separate table so no transcript/media/preview query can reach it and the
  // portable snapshot never selects it. It is purged after UNSENT_HOLD_MS.
  `create table if not exists unsent_holds (
    message_id text primary key references messages(id) on delete cascade,
    conversation_id text not null,
    author_id text not null,
    recipient_id text not null,
    body text not null,
    context_report_id text,
    reply_to_id text,
    location_lat real,
    location_lng real,
    location_accuracy_m real,
    held_at integer not null,
    expires_at integer not null,
    check (length(body) <= 100000),
    check (expires_at > held_at)
  )`,
  `create index if not exists ix_unsent_holds_expiry on unsent_holds(expires_at)`,
  // Deliberately no foreign key: a same-user deletion event may arrive before the
  // message content it hides (R3 §9 restore ordering).
  `create table if not exists deleted_for_me (
    message_id text primary key,
    conversation_id text,
    deleted_at integer not null
  )`,
  `create table if not exists conversation_cleared (
    conversation_id text primary key references conversations(id) on delete cascade,
    through_sequence integer not null,
    cleared_at integer not null
  )`,
  `create table if not exists conversation_state (
    conversation_id text primary key references conversations(id) on delete cascade,
    peer_id text not null,
    read_through integer not null default 0 check (read_through >= 0),
    updated_at integer not null default 0,
    projection_json text,
    observed_at integer
  )`,
  `create table if not exists messaging_state_events (
    event_id text primary key,
    sequence integer not null unique,
    change_json text not null
  )`,
  // v6: chat attachment metadata, additive. Bytes live in the mediaBytes store,
  // never here. `state = 'UPLOADING'` *is* the lease, so token and lease_until
  // exist exactly then; a stale token cannot outlive the state that held it.
  // The lowercase digest is compared as a string downstream. Inbound rows exist
  // only after verified bytes arrive; they never enter the local upload queue.
  `create table if not exists media_attachments (
    id text primary key not null check (${uuidCheck("id")}),
    message_id text not null references messages(id) on delete cascade check (${uuidCheck("message_id")}),
    direction text not null check (direction in ('OUT','IN')),
    sha256 text not null check (length(sha256) = 64 and sha256 not glob '*[^0-9a-f]*'),
    mime text not null check (mime in ('image/jpeg','image/png','image/webp','audio/webm','audio/mp4')),
    byte_size integer not null check (typeof(byte_size) = 'integer' and byte_size between 1 and 20971520),
    width integer not null check (typeof(width) = 'integer' and width between 1 and 8192),
    height integer not null check (typeof(height) = 'integer' and height between 1 and 8192),
    duration_ms integer check (duration_ms is null or (typeof(duration_ms) = 'integer' and duration_ms between 500 and 300000)),
    expires_at integer check (expires_at is null or (typeof(expires_at) = 'integer' and expires_at between 1 and 9007199254740991)),
    last_access_at integer not null check (typeof(last_access_at) = 'integer' and last_access_at between 0 and 9007199254740991),
    state text not null check (state in ('QUEUED','UPLOADING','FAILED','AWAITING_ACK','READY','EVICTED')),
    attempts integer not null default 0 check (typeof(attempts) = 'integer' and attempts between 0 and 9007199254740991),
    token text check (token is null or (${uuidCheck("token")})),
    lease_until integer check (lease_until is null or (typeof(lease_until) = 'integer' and lease_until between 1 and 9007199254740991)),
    check ((state = 'UPLOADING' and token is not null and lease_until is not null)
      or (state <> 'UPLOADING' and token is null and lease_until is null)),
    check (direction = 'OUT' or expires_at is not null),
    check (direction = 'OUT' or state in ('AWAITING_ACK','READY','EVICTED')),
    check ((mime like 'audio/%') = (duration_ms is not null)),
    check (mime not like 'audio/%' or (width = 1 and height = 1))
  )`,
  // One attachment per message in this schema, and the lookup the adapters use.
  // A unique index provides both the uniqueness rule and the index.
  `create unique index if not exists ux_media_attachments_message
    on media_attachments(message_id)`,
] as const;

/**
 * Conversation-level read watermarks, one `messaging_meta` row per conversation
 * and per fact. A receipt round writes one of these instead of one row per
 * message, so the read-fact cost never grows with message count.
 */
export const PEER_READ_THROUGH_PREFIX = "peer_read_through:";
export const RECEIPT_OBSERVED_THROUGH_PREFIX = "receipt_observed_through:";
/** Per-message fact rows carried by a restored snapshot; never written in traffic. */
export const READ_FACT_PREFIX = "read_facts:";

/**
 * Every message column except the derived read facts. A snapshot identity probe
 * (`getSnapshotMessage`) reads only these: deriving a fact there would run the
 * watermark and reply lookups once per imported message for a value nobody reads.
 */
const MESSAGE_FIELDS = `m.id as id, m.conversation_id as conversationId,
  m.author_id as authorId, m.recipient_id as recipientId, m.body as body, m.message_type as messageType,
  m.context_report_id as contextReportId, m.reply_to_id as replyToId,
  m.location_lat as locationLat, m.location_lng as locationLng,
  m.location_accuracy_m as locationAccuracy,
  m.server_event_id as eventId, m.server_sequence as sequence, m.unsent_at as unsentAt, m.created_at as createdAt`;

/**
 * All three read facts are derived here, in one query, from watermarks and the
 * messages themselves:
 *
 *  - bit 1 `readByPeer`: a reply always proves earlier own messages seen, and a
 *    receipt RPC can prove read up to one own position. Both are unioned. The
 *    reply is one `max()` over the peer's positions rather than a correlated
 *    `exists`: `check (author_id <> recipient_id)` on the table plus the
 *    adapter's immutable one-peer-per-conversation binding mean the only other
 *    author this conversation can hold is `m.recipient_id`. When the peer has no
 *    positioned message the maximum is NULL, the comparison is NULL, and the
 *    clause is false — the correct "no reply yet" answer. The subquery is served
 *    by `ix_messages_conversation_author` as a single seek.
 *  - bit 2 `readLocally`: the existing local read-through cursor.
 *  - bit 4 `receiptObserved`: the one observed inbound position this device has
 *    acknowledged, so an older known inbound message is not re-observed.
 *
 * A `messaging_meta` row named `read_facts:<id>` is still unioned: a build that
 * predates these watermarks wrote one such row per message, and a restored
 * snapshot carries per-message local-read and observation state that no prefix
 * watermark can restate without also claiming messages this device has never
 * seen. Facts are true-only, so keeping the union never invents or retracts a
 * tick. Traffic writes none of these rows; only a restore does.
 */
const MESSAGE_FACTS = `(coalesce((select cast(value as integer) from messaging_meta where key = '${READ_FACT_PREFIX}' || m.id), 0)
    | case when m.author_id = (select value from messaging_meta where key = 'account_id')
      and (m.server_sequence <= coalesce((select cast(value as integer) from messaging_meta
          where key = '${PEER_READ_THROUGH_PREFIX}' || m.conversation_id), 0)
        or m.server_sequence < (select max(p.server_sequence) from messages p
          where p.conversation_id = m.conversation_id and p.author_id = m.recipient_id))
      then 1 else 0 end
    | case when m.recipient_id = (select value from messaging_meta where key = 'account_id')
      and m.server_sequence <= coalesce((select read_through from conversation_state where conversation_id = m.conversation_id), 0)
      then 2 else 0 end
    | case when m.recipient_id = (select value from messaging_meta where key = 'account_id')
      and m.server_sequence <= coalesce((select cast(value as integer) from messaging_meta
          where key = '${RECEIPT_OBSERVED_THROUGH_PREFIX}' || m.conversation_id), 0)
      then 4 else 0 end) as readFacts`;

const MESSAGE_COLUMNS = `${MESSAGE_FIELDS}, ${MESSAGE_FACTS}`;

/**
 * The participant/visibility rule a peer-read proof must satisfy: this account
 * authored the message, it is accepted, and it is still visible here. The
 * validation query and the watermark write interpolate the same expression, so
 * the position written is always computed over exactly the ids that validated.
 * The marker is the adapter's established substitution marker (the outbox
 * statement uses it too): the fixture exporter strips it, while the native
 * transport rejects any comment that actually reaches it.
 */
const PEER_READ_SCOPE = `m.conversation_id = ? and m.id in (/*exclude*/) and m.author_id = ?
      and m.server_sequence is not null and m.unsent_at is null
      and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and m.server_sequence > coalesce((select c.through_sequence from conversation_cleared c
        where c.conversation_id = m.conversation_id), 0)`;

const MEDIA_COLUMNS = `a.id as id, a.message_id as messageId, a.direction as direction,
  a.sha256 as sha256, a.mime as mime, a.byte_size as byteSize, a.width as width,
  a.height as height, a.duration_ms as durationMs, a.expires_at as expiresAt, a.last_access_at as lastAccessAt,
  a.state as state, a.attempts as attempts, a.token as token, a.lease_until as leaseUntil`;

export const MESSAGING_SQLITE_STATEMENTS = {
  getMeta: `select value from messaging_meta where key = ?`,
  setMeta: `insert into messaging_meta(key,value) values(?,?) on conflict(key) do update set value=excluded.value`,
  purgeHistory: [
    "delete from media_attachments", "delete from outbox", "delete from mailbox_seen",
    "delete from tombstones", "delete from deleted_for_me", "delete from conversation_cleared",
    "delete from conversation_state", "delete from messaging_state_events", "delete from messages",
    "delete from unsent_holds", "delete from conversations",
    "delete from messaging_meta where key not in ('account_id', 'device_id', 'schema_version', 'history_purged', 'media_purged')",
  ],
  historyRowCount: `select (select count(*) from media_attachments) + (select count(*) from outbox)
    + (select count(*) from mailbox_seen) + (select count(*) from tombstones)
    + (select count(*) from deleted_for_me) + (select count(*) from conversation_cleared)
    + (select count(*) from conversation_state) + (select count(*) from messaging_state_events)
    + (select count(*) from messages) + (select count(*) from conversations)
    + (select count(*) from unsent_holds)
    + (select count(*) from messaging_meta where key not in
      ('account_id', 'device_id', 'schema_version', 'history_purged', 'media_purged')) as n`,
  getStateCursor: `select event_id as eventId, sequence from messaging_state_events order by sequence desc limit 1`,
  getStateEvent: `select sequence, change_json as changeJson from messaging_state_events where event_id = ?`,
  insertStateEvent: `insert into messaging_state_events(event_id,sequence,change_json) values(?,?,?)`,
  erasePersonalMessage: `update messages set body=null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null where id=?`,
  erasePersonalConversation: `update messages set body=null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null where conversation_id=? and server_sequence<=?`,
  getMetaRows: `select key, value from messaging_meta
    where key in ('account_id', 'device_id', 'schema_version')`,
  setMetaIfAbsent: `insert or ignore into messaging_meta (key, value) values (?, ?)`,
  setSchemaVersion: `update messaging_meta set value = ? where key = 'schema_version'`,
  insertConversation: `insert or ignore into conversations (id, created_at, updated_at)
    values (?, ?, ?)`,
  getLastSequence: `select last_sequence as lastSequence from conversations where id = ?`,
  touchConversation: `update conversations
    set last_sequence = max(last_sequence, ?), updated_at = ?
    where id = ?`,
  insertConversationState: `insert or ignore into conversation_state (conversation_id, peer_id)
    values (?, ?)`,
  getConversationState: `select conversation_id as conversationId, peer_id as peerId,
    read_through as readThrough, updated_at as updatedAt, projection_json as projectionJson,
    observed_at as observedAt from conversation_state where conversation_id = ?`,
  listConversationStates: `select conversation_id as conversationId, peer_id as peerId,
    read_through as readThrough, updated_at as updatedAt, projection_json as projectionJson,
    observed_at as observedAt from conversation_state`,
  getConversationParticipants: `select distinct author_id as authorId, recipient_id as recipientId
    from messages where conversation_id = ?`,
  touchConversationState: `update conversation_state set updated_at = ? where conversation_id = ?`,
  cacheConversation: `update conversation_state set projection_json = ?, observed_at = ? where conversation_id = ?`,
  markConversationRead: `update conversation_state set read_through = max(read_through, ?) where conversation_id = ?`,
  maxConversationSequence: `select coalesce(max(server_sequence), 0) as sequence from messages where conversation_id = ?`,
  /**
   * Validation and reduction in one read: how many of the ids a receipt round
   * returned are this account's own visible accepted messages, and the highest
   * position among them. A batch partly invalidated by another device still
   * writes the covered position instead of discarding every id.
   */
  peerReadScope: `select count(*) as covered, coalesce(max(m.server_sequence), 0) as through
    from messages m where ${PEER_READ_SCOPE}`,
  /** The covered peer-read position; monotonic, one meta row per conversation. */
  mergePeerReadThrough: `insert into messaging_meta (key, value) values ('${PEER_READ_THROUGH_PREFIX}' || ?, ?)
    on conflict(key) do update set value = cast(max(cast(messaging_meta.value as integer),
      cast(excluded.value as integer)) as text)`,
  /** The one observed inbound position; monotonic, one meta row per conversation. */
  mergeReceiptObservedThrough: `insert into messaging_meta (key, value) values ('${RECEIPT_OBSERVED_THROUGH_PREFIX}' || ?, ?)
    on conflict(key) do update set value = cast(max(cast(messaging_meta.value as integer),
      cast(excluded.value as integer)) as text)`,
  /** Restore-only: union a snapshot's per-message facts into that message's row. */
  mergeSnapshotReadFact: `insert into messaging_meta (key, value) values ('${READ_FACT_PREFIX}' || ?, ?)
    on conflict(key) do update set value = cast(cast(messaging_meta.value as integer) | cast(excluded.value as integer) as text)`,
  /** Monotonic meta write, used when a snapshot is replayed into this device. */
  mergeMetaMax: `insert into messaging_meta (key, value) values (?, ?)
    on conflict(key) do update set value = cast(max(cast(messaging_meta.value as integer),
      cast(excluded.value as integer)) as text)`,
  /** Internal identity lookup: ignores personal visibility. */
  getMessage: `select ${MESSAGE_COLUMNS} from messages m where m.id = ?`,
  /** Consumer read: honours delete-for-me and clear-through. */
  getVisibleMessage: `select ${MESSAGE_COLUMNS} from messages m
    where m.id = ?
      and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and (m.server_sequence is null or m.server_sequence > coalesce(
        (select c.through_sequence from conversation_cleared c
          where c.conversation_id = m.conversation_id), 0))`,
  listMessages: `select ${MESSAGE_COLUMNS} from messages m
    where m.conversation_id = ?
      and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and not (m.unsent_at is not null and m.server_sequence is null)
      and (m.server_sequence is null or m.server_sequence > coalesce(
        (select c.through_sequence from conversation_cleared c
          where c.conversation_id = m.conversation_id), 0))
    order by (m.server_sequence is null), m.server_sequence, m.enqueue_order, m.id`,
  /**
   * Cross-conversation search in one statement, so ordinary body hits and
   * chat-file candidates come from the same snapshot and share the
   * `listMessages` visibility predicates. The ordinary branch is bounded in SQL
   * and keeps `instr`, so `%` and `_` stay literal. A chat-file marker hit
   * cannot be found this way: its display name lives in a base64url payload, so
   * every visible marker row is a candidate for decoding in JS. `ltrim` uses the
   * caller's ECMAScript trim set, so a padded marker is recognised here and can
   * neither fill the bounded ordinary branch nor have its encoded line matched
   * as text. `fileCandidate` tells the adapter which rows still need decoding.
   * Newest first, then binary id while equal timestamps stay stable.
   */
  searchMessages: `select * from (
    select ${MESSAGE_COLUMNS}, 0 as fileCandidate from messages m
      where m.body is not null
        and instr(lower(m.body), ?) > 0
        and instr(ltrim(m.body, ?), ?) <> 1
        and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
        and not (m.unsent_at is not null and m.server_sequence is null)
        and (m.server_sequence is null or m.server_sequence > coalesce(
          (select c.through_sequence from conversation_cleared c
            where c.conversation_id = m.conversation_id), 0))
      order by m.created_at desc, m.id
      limit ?
  )
  union all
  select * from (
    select ${MESSAGE_COLUMNS}, 1 as fileCandidate from messages m
      where m.body is not null
        and instr(ltrim(m.body, ?), ?) = 1
        and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
        and not (m.unsent_at is not null and m.server_sequence is null)
        and (m.server_sequence is null or m.server_sequence > coalesce(
          (select c.through_sequence from conversation_cleared c
            where c.conversation_id = m.conversation_id), 0))
  )
  order by createdAt desc, id`,
  listInboxMessages: `select ${MESSAGE_COLUMNS} from messages m
    where not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and (m.server_sequence is null or m.server_sequence > coalesce(
        (select c.through_sequence from conversation_cleared c
          where c.conversation_id = m.conversation_id), 0))`,
  getMessageByEvent: `select ${MESSAGE_COLUMNS} from messages m
    where m.server_event_id = ?`,
  insertMessage: `insert into messages
    (id, conversation_id, author_id, recipient_id, body, created_at, message_type,
      context_report_id, reply_to_id, location_lat, location_lng, location_accuracy_m, enqueue_order)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (select coalesce(max(enqueue_order), 0) + 1 from messages))`,
  insertTombstonedMessage: `insert into messages
    (id, conversation_id, author_id, recipient_id, body, created_at, unsent_at, message_type)
    values (?, ?, ?, ?, null, ?, ?, ?)`,
  messageColumns: `pragma table_info(messages)`,
  addMessageType: `alter table messages add column message_type text check (message_type in ('TEXT','MEDIA'))`,
  // v12: SQLite has no `add column if not exists`, so `messageColumns` decides.
  addMessageReply: `alter table messages add column reply_to_id text`,
  addMessageEnqueueOrder: `alter table messages add column enqueue_order integer`,
  backfillMessageEnqueueOrder: `update messages set enqueue_order = rowid where enqueue_order is null`,
  backfillMediaType: `update messages set message_type='MEDIA' where message_type is null
    and exists (select 1 from media_attachments a where a.message_id=messages.id)`,
  bindMessageType: `update messages set message_type=? where id=? and message_type is null`,
  setMessageServer: `update messages set server_event_id = ?, server_sequence = ?
    where id = ? and server_event_id is null`,
  clearMessageBody: `update messages set body = null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null, unsent_at = coalesce(unsent_at, ?)
    where id = ?`,
  getMailboxEvent: `select event_id as eventId, message_id as messageId, sequence
    from mailbox_seen where mailbox_id = ?`,
  insertMailboxEvent: `insert into mailbox_seen
    (mailbox_id, event_id, message_id, sequence, applied_at)
    values (?, ?, ?, ?, ?)`,
  getTombstone: `select message_id as messageId, conversation_id as conversationId,
    recipient_id as recipientId, unsent_at as unsentAt, unsent_by as unsentBy
    from tombstones where message_id = ?`,
  insertTombstone: `insert into tombstones (message_id, conversation_id, recipient_id, unsent_at, unsent_by)
    values (?, ?, ?, ?, ?)`,
  // Additive v1–v3 -> v4 migration. `pragma table_info` decides whether the
  // column already exists; SQLite has no `add column if not exists`.
  tombstoneColumns: `pragma table_info(tombstones)`,
  addTombstoneRecipient: `alter table tombstones add column recipient_id text`,
  /** Legacy v3 tombstone gains its recipient once an authoritative event names it. */
  bindTombstoneRecipient: `update tombstones set recipient_id = ?
    where message_id = ? and recipient_id is null`,
  enqueueOutbox: `insert or ignore into outbox (message_id, status, expected_epoch)
    values (?, 'QUEUED', ?)`,
  listOutbox: `select o.message_id as messageId,
    case when m.message_type is null then 'NEEDS_REVIEW' else o.status end as status,
    o.attempts, o.token, o.lease_until as leaseUntil, o.expected_epoch as expectedEpoch,
    o.accepted
    from outbox o join messages m on m.id=o.message_id order by o.message_id`,
  // Android24 ships SQLite older than RETURNING/UPSERT. The adapter executes
  // selection/claim/read-back under BEGIN IMMEDIATE, not as independent writes.
  // An accepted row is excluded: the server already committed it, so only its
  // echo may settle it and a second SEND would be duplicate work.
  nextOutbox: `
       select o.message_id as messageId from outbox o
        join messages m on m.id = o.message_id
      where o.accepted = 0
        and (o.status in ('QUEUED', 'FAILED')
          or (o.status = 'SENDING' and o.lease_until <= ?))
        and m.body is not null
        and m.unsent_at is null
         and m.server_event_id is null
         and m.message_type is not null
      /*exclude*/
       order by m.enqueue_order, m.id
      limit 1
    `,
  claimOutbox: `update outbox
    set status = 'SENDING', token = ?, lease_until = ?, attempts = attempts + 1
    where message_id = ?`,
  /**
   * One conversation's outbox in `nextOutbox` order, for a batch run claim. The
   * join restates every identity/classification guard `nextOutbox` applies, so
   * an erased, unsent, echoed or quarantined row is passed over exactly as a
   * single claim passes it instead of being claimed or blocking the run.
   */
  listConversationOutbox: `select o.message_id as messageId, o.status, o.attempts, o.token,
    o.lease_until as leaseUntil, o.expected_epoch as expectedEpoch, o.accepted
    from outbox o join messages m on m.id = o.message_id
    where m.conversation_id = ?
      and m.body is not null
      and m.unsent_at is null
      and m.server_event_id is null
      and m.message_type is not null
    order by m.enqueue_order, m.id`,
  /**
   * The submit lane's claim: one row, one turn. The EXISTS applies the same
   * identity/classification guards `nextOutbox` applies, so an erased, unsent,
   * echoed or quarantined row changes nothing and takes no lease.
   */
  claimSubmittedOutbox: `update outbox
    set status = 'SENDING', token = ?, lease_until = ?, attempts = attempts + 1
    where message_id = ?
      and accepted = 0
      and (status in ('QUEUED', 'FAILED')
        or (status = 'SENDING' and lease_until <= ?))
      and exists (select 1 from messages m where m.id = outbox.message_id
        and m.body is not null
        and m.unsent_at is null
        and m.server_event_id is null
        and m.message_type is not null)`,
  /** Local acceptance only; the echo still supplies the server identity. */
  acceptOutbox: `update outbox set accepted = 1
    where message_id = ? and token = ? and attempts = ? and status = 'SENDING'`,
  getOutboxClaim: `select message_id as messageId, attempts, expected_epoch as expectedEpoch
    from outbox where message_id = ?`,
  /** v7 -> v8 additive migration; `pragma table_info` makes it idempotent. */
  outboxColumns: `pragma table_info(outbox)`,
  addOutboxEpoch: `alter table outbox add column expected_epoch text`,
  addOutboxAccepted: `alter table outbox add column accepted integer not null default 0`,
  /**
   * Explicit admission may bind the boundary to a row queued by a build that
   * predates the epoch. A boundary the row already carries is never overwritten:
   * that intent belongs to the moment the user composed it.
   */
  bindOutboxEpoch: `update outbox set expected_epoch = ?
    where message_id = ? and expected_epoch is null`,
  /** User-initiated retry: rebind to the current boundary and clear the lease. */
  retryOutbox: `update outbox
    set status = 'QUEUED', attempts = 0, token = null, lease_until = null, expected_epoch = ?
    where message_id = ? and status in ('QUEUED', 'FAILED')`,
  /** An accepted row is never failed back into a retryable state: the server
   * already committed that id, so only its echo may settle it. */
  failOutbox: `update outbox set status = 'FAILED', token = null, lease_until = null
    where message_id = ? and token = ? and attempts = ? and status = 'SENDING'
      and accepted = 0`,
  completeOutbox: `delete from outbox where message_id = ?`,
  deleteOutbox: `delete from outbox where message_id = ?`,
  deleteForMe: `insert or ignore into deleted_for_me (message_id, conversation_id, deleted_at)
    values (?, ?, ?)`,
  isDeletedForMe: `select 1 as present from deleted_for_me where message_id = ?`,
  getDeletedForMe: `select conversation_id as conversationId from deleted_for_me where message_id = ?`,
  getClearThrough: `select through_sequence as throughSequence from conversation_cleared where conversation_id=?`,
  insertClearConversation: `insert or ignore into conversation_cleared (conversation_id, through_sequence, cleared_at)
    values (?, ?, ?)`,
  clearConversation: `update conversation_cleared
    set through_sequence = max(through_sequence, ?), cleared_at = ? where conversation_id = ?`,

  // ---- v13: local hidden unsent copy ----
  insertUnsentHold: `insert into unsent_holds
    (message_id, conversation_id, author_id, recipient_id, body, context_report_id,
      reply_to_id, location_lat, location_lng, location_accuracy_m, held_at, expires_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(message_id) do nothing`,
  getUnsentHold: `select message_id as messageId, conversation_id as conversationId,
    author_id as authorId, recipient_id as recipientId, body, context_report_id as contextReportId,
    reply_to_id as replyToId, location_lat as locationLat, location_lng as locationLng,
    location_accuracy_m as locationAccuracy, held_at as heldAt, expires_at as expiresAt
    from unsent_holds where message_id = ? and expires_at > ?`,
  listUnsentHolds: `select message_id as messageId, conversation_id as conversationId,
    author_id as authorId, recipient_id as recipientId, body, context_report_id as contextReportId,
    reply_to_id as replyToId, location_lat as locationLat, location_lng as locationLng,
    location_accuracy_m as locationAccuracy, held_at as heldAt, expires_at as expiresAt
    from unsent_holds where conversation_id = ? and expires_at > ? order by held_at, message_id`,
  deleteUnsentHold: `delete from unsent_holds where message_id = ?`,
  deleteUnsentHoldsThrough: `delete from unsent_holds where message_id in
    (select id from messages where conversation_id = ? and server_sequence <= ?)`,
  purgeExpiredUnsentHolds: `delete from unsent_holds where expires_at <= ?`,

  // ---- v4 -> v5: messages.body admits '' (image-only caption) ----
  /** Fingerprint of the live table; the CHECK cannot be altered in place. */
  messagesTableSql: `select sql from sqlite_master where type = 'table' and name = 'messages'`,
  /** The same columns and constraints, with the body CHECK relaxed to <= 100000. */
  createMessagesV5: `create table messages_v5 (
    id text primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    author_id text not null,
    recipient_id text not null,
    body text,
    server_event_id text,
    server_sequence integer,
    created_at integer not null,
    unsent_at integer,
    check (author_id <> recipient_id),
    check (body is null or length(body) <= 100000),
    check ((server_event_id is null) = (server_sequence is null)),
    unique (conversation_id, server_sequence)
  )`,
  copyMessagesV5: `insert into messages_v5
    (id, conversation_id, author_id, recipient_id, body, server_event_id,
      server_sequence, created_at, unsent_at)
    select id, conversation_id, author_id, recipient_id, body, server_event_id,
      server_sequence, created_at, unsent_at from messages`,
  // Exact set comparison over every column, in both directions. A count alone
  // would accept a copy that silently dropped one row and duplicated another.
  missingMessagesV5: `select count(*) as n from (
    select id, conversation_id, author_id, recipient_id, body, server_event_id,
      server_sequence, created_at, unsent_at from messages
    except
    select id, conversation_id, author_id, recipient_id, body, server_event_id,
      server_sequence, created_at, unsent_at from messages_v5)`,
  extraMessagesV5: `select count(*) as n from (
    select id, conversation_id, author_id, recipient_id, body, server_event_id,
      server_sequence, created_at, unsent_at from messages_v5
    except
    select id, conversation_id, author_id, recipient_id, body, server_event_id,
      server_sequence, created_at, unsent_at from messages)`,
  dropMessages: `drop table messages`,
  renameMessagesV5: `alter table messages_v5 rename to messages`,
  // Indexes are dropped with their table, so all three are recreated by name.
  recreateMessagesEventIndex: `create unique index if not exists ux_messages_event
    on messages(server_event_id) where server_event_id is not null`,
  recreateMessagesConversationIndex: `create index if not exists ix_messages_conversation
    on messages(conversation_id, server_sequence)`,
  recreateMessagesConversationAuthorIndex: `create index if not exists ix_messages_conversation_author
    on messages(conversation_id, author_id, server_sequence)`,
  /** Foreign keys are off during the rebuild, so integrity is proven afterwards. */
  foreignKeyCheck: `pragma foreign_key_check`,

  // ---- v8 -> v9: messages admits LOCATION and the bounded payload columns ----
  // Same documented rebuild as v5, because SQLite cannot alter a CHECK in place.
  createMessagesV9: `create table messages_v9 (
    id text primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    author_id text not null,
    recipient_id text not null,
    body text,
    message_type text check (message_type in ('TEXT','MEDIA','LOCATION')),
    context_report_id text,
    location_lat real,
    location_lng real,
    location_accuracy_m real,
    server_event_id text,
    server_sequence integer,
    created_at integer not null,
    unsent_at integer,
    check (author_id <> recipient_id),
    check (body is null or length(body) <= 100000),
    check (context_report_id is null or message_type = 'TEXT'),
    check ((location_lat is null and location_lng is null and location_accuracy_m is null)
      or (message_type = 'LOCATION' and location_lat is not null and location_lng is not null and location_lat between -90 and 90
        and location_lng between -180 and 180
        and (location_accuracy_m is null or (location_accuracy_m > 0 and location_accuracy_m <= 100000)))),
    check ((server_event_id is null) = (server_sequence is null)),
    unique (conversation_id, server_sequence)
  )`,
  // Existing rows keep their classification and gain NULL payload columns; a
  // legacy row is never inferred to be TEXT.
  copyMessagesV9: `insert into messages_v9
    (id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at)
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages`,
  missingMessagesV9: `select count(*) as n from (
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages
    except
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages_v9)`,
  extraMessagesV9: `select count(*) as n from (
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages_v9
    except
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages)`,
  renameMessagesV9: `alter table messages_v9 rename to messages`,

  // ---- portable history snapshot (backup/restore) ----
  // Only accepted messages are portable: a pending send is device-local work,
  // not history, and must never be re-sent by a restore.
  listSnapshotConversations: `select id, last_sequence as lastSequence,
    created_at as createdAt, updated_at as updatedAt from conversations`,
  listSnapshotMessages: `select ${MESSAGE_COLUMNS}, m.created_at as createdAt from messages m
    where m.server_event_id is not null and m.server_sequence is not null`,
  /** Settled attachments of accepted messages; a pending upload is not history. */
  listSnapshotMedia: `select a.id as id, a.message_id as messageId, a.direction as direction,
    a.sha256 as sha256, a.mime as mime, a.byte_size as byteSize, a.width as width,
    a.height as height, a.duration_ms as durationMs, a.expires_at as expiresAt
    from media_attachments a join messages m on m.id = a.message_id
    where m.server_event_id is not null and m.server_sequence is not null
      and a.state in ('READY','EVICTED','AWAITING_ACK')
    order by a.id`,
  listSnapshotTombstones: `select message_id as messageId, conversation_id as conversationId,
    recipient_id as recipientId, unsent_at as unsentAt, unsent_by as unsentBy from tombstones`,
  listSnapshotDeletedForMe: `select message_id as messageId, conversation_id as conversationId,
    deleted_at as deletedAt from deleted_for_me`,
  listSnapshotClears: `select conversation_id as conversationId,
    through_sequence as throughSequence, cleared_at as clearedAt from conversation_cleared`,
  /** Deterministic and commutative: min creation, max activity, max sequence. */
  mergeConversation: `update conversations
    set last_sequence = max(last_sequence, ?), updated_at = max(updated_at, ?),
      created_at = min(created_at, ?) where id = ?`,
  getConversationCreated: `select created_at as createdAt from conversations where id = ?`,
  getSnapshotMessage: `select ${MESSAGE_FIELDS} from messages m where m.id = ?`,
  /** One unsend is one event: the message adopts the tombstone's stamp if it has none. */
  setMessageUnsentAt: `update messages set unsent_at = ?
    where id = ? and unsent_at is null`,
  // Two different messages cannot occupy the same (conversation, sequence), so a
  // snapshot claiming one is contradicting this store, not merely adding to it.
  getMessageAtSequence: `select id from messages
    where conversation_id = ? and server_sequence = ?`,
  insertSnapshotMessage: `insert into messages
    (id, conversation_id, author_id, recipient_id, body, created_at,
      server_event_id, server_sequence, unsent_at, message_type,
      context_report_id, reply_to_id, location_lat, location_lng, location_accuracy_m)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  updateSnapshotMessage: `update messages set body = ?, unsent_at = ?, created_at = ?
    where id = ?`,
  /** Union by message id, with a commutative tie-break on both metadata columns. */
  mergeDeletedForMe: `update deleted_for_me
    set conversation_id = coalesce(conversation_id, ?), deleted_at = min(deleted_at, ?)
    where message_id = ?`,
  mergeClear: `update conversation_cleared
    set through_sequence = max(through_sequence, ?), cleared_at = max(cleared_at, ?)
    where conversation_id = ?`,
  // Anti-resurrection backstop, run inside the import transaction: no path may
  // leave a body visible behind a tombstone, a personal deletion or a clear.
  suppressTombstonedBodies: `update messages set body = null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null
    where id in (select message_id from tombstones)`,
  suppressDeletedBodies: `update messages set body = null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null
    where id in (select message_id from deleted_for_me)`,
  /** An unsent message is never readable, whether or not its tombstone travelled. */
  suppressUnsentBodies: `update messages set body = null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null
    where body is null or unsent_at is not null`,
  suppressClearedBodies: `update messages set body = null, context_report_id=null, reply_to_id=null,
    location_lat=null, location_lng=null, location_accuracy_m=null
    where server_sequence is not null
      and exists (select 1 from conversation_cleared c
        where c.conversation_id = messages.conversation_id
          and messages.server_sequence <= c.through_sequence)`,

  // ---- v6: chat media attachment metadata ----
  insertMediaAttachment: `insert into media_attachments
    (id, message_id, direction, sha256, mime, byte_size, width, height, duration_ms, expires_at,
      last_access_at, state, attempts, token, lease_until)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  getMediaAttachment: `select ${MEDIA_COLUMNS} from media_attachments a where a.id = ?`,
  getMediaByMessage: `select ${MEDIA_COLUMNS} from media_attachments a where a.message_id = ?`,
  /** A row is only rendered or claimed behind a parent this account can see. */
  getMediaParent: `select m.id as id from messages m
    where m.id = ?
      and m.body is not null
      and m.unsent_at is null
      and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and (m.server_sequence is null or m.server_sequence > coalesce(
        (select c.through_sequence from conversation_cleared c
          where c.conversation_id = m.conversation_id), 0))`,
  listMediaForConversation: `select ${MEDIA_COLUMNS} from media_attachments a
    join messages m on m.id = a.message_id
    where m.conversation_id = ?
      and m.body is not null and m.unsent_at is null
      and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and (m.server_sequence is null or m.server_sequence > coalesce(
        (select c.through_sequence from conversation_cleared c
          where c.conversation_id = m.conversation_id), 0))
    order by (m.server_sequence is null), m.server_sequence, m.id, a.id`,
  /**
   * The only claimable rows. The text echo must already be stored: reserve
   * requires an authored server message, so claiming earlier would POST for a
   * message the server has never seen.
   */
  nextMediaUpload: `select a.id as id, m.conversation_id as conversationId from media_attachments a
    join messages m on m.id = a.message_id
    where (a.state in ('QUEUED', 'FAILED')
        or (a.state = 'UPLOADING' and a.lease_until <= ?))
      and m.server_event_id is not null
      and m.server_sequence is not null
      and m.body is not null
      and m.unsent_at is null
      and not exists (select 1 from deleted_for_me d where d.message_id = m.id)
      and (m.server_sequence > coalesce(
        (select c.through_sequence from conversation_cleared c
          where c.conversation_id = m.conversation_id), 0))
    order by a.last_access_at, a.id`,
  claimMediaUpload: `update media_attachments
    set state = 'UPLOADING', token = ?, lease_until = ?, attempts = attempts + 1
    where id = ?`,
  getMediaClaim: `select attempts from media_attachments where id = ?`,
  failMediaUpload: `update media_attachments
    set state = 'FAILED', token = null, lease_until = null, last_access_at = ?
    where id = ? and token = ? and attempts = ? and state = 'UPLOADING'`,
  completeMediaUpload: `update media_attachments
    set state = 'AWAITING_ACK', token = null, lease_until = null
    where id = ? and token = ? and attempts = ? and state = 'UPLOADING'`,
  markMediaReady: `update media_attachments
    set state = 'READY', token = null, lease_until = null
    where id = ? and state = 'AWAITING_ACK'`,
  /** Replay: keep a known expiry rather than replacing it with NULL. */
  setMediaAwaitingAck: `update media_attachments
    set state = 'AWAITING_ACK', token = null, lease_until = null,
      expires_at = coalesce(?, expires_at), last_access_at = ?
    where id = ?`,
  touchMediaAccess: `update media_attachments set last_access_at = ? where id = ?`,
  evictableMedia: `select id from media_attachments where state = 'READY'
    order by last_access_at, id limit ?`,
  markMediaEvicted: `update media_attachments set state = 'EVICTED'
    where id = ? and state = 'READY'`,
  restoreEvictedMedia: `update media_attachments set state = 'READY', last_access_at = ?
    where id = ? and state = 'EVICTED'`,
  /** `EVICTED` is excluded, so the sweep also reclaims bytes it still holds. */
  listLiveMediaIds: `select id from media_attachments where state <> 'EVICTED'`,
  suppressedMedia: `select a.id as id from media_attachments a
    left join messages m on m.id = a.message_id
    where m.id is null or m.body is null or m.unsent_at is not null
      or exists (select 1 from deleted_for_me d where d.message_id = m.id)
      or exists (select 1 from conversation_cleared c where c.conversation_id = m.conversation_id
        and m.server_sequence <= c.through_sequence)`,
  listMediaIdsForMessage: `select id from media_attachments where message_id = ?`,
  deleteMediaAttachment: `delete from media_attachments where id = ?`,
  deleteAllMedia: `delete from media_attachments`,
  // --- v11: voice notes -----------------------------------------------------
  // A voice note is a `VOICE` message whose bytes ride the same verified
  // attachment row as a photo. Two CHECKs must widen and one column is added,
  // so both tables are rebuilt with the same proven copy-and-verify procedure
  // the messages rebuild already uses.
  createMessagesV11: `create table messages_v11 (
    id text primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    author_id text not null,
    recipient_id text not null,
    body text,
    message_type text check (message_type in ('TEXT','MEDIA','LOCATION','VOICE')),
    context_report_id text,
    location_lat real,
    location_lng real,
    location_accuracy_m real,
    server_event_id text,
    server_sequence integer,
    created_at integer not null,
    unsent_at integer,
    check (author_id <> recipient_id),
    check (body is null or length(body) <= 100000),
    check (context_report_id is null or message_type = 'TEXT'),
    check ((location_lat is null and location_lng is null and location_accuracy_m is null)
      or (message_type = 'LOCATION' and location_lat is not null and location_lng is not null and location_lat between -90 and 90
        and location_lng between -180 and 180
        and (location_accuracy_m is null or (location_accuracy_m > 0 and location_accuracy_m <= 100000)))),
    check (message_type not in ('VOICE') or (body is null or body = '')),
    check ((server_event_id is null) = (server_sequence is null)),
    unique (conversation_id, server_sequence)
  )`,
  copyMessagesV11: `insert into messages_v11
    (id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at)
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages`,
  missingMessagesV11: `select count(*) as n from (
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages
    except
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages_v11)`,
  extraMessagesV11: `select count(*) as n from (
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages_v11
    except
    select id, conversation_id, author_id, recipient_id, body, message_type, server_event_id,
      server_sequence, created_at, unsent_at from messages)`,
  dropMessagesV11: `drop table messages`,
  renameMessagesV11: `alter table messages_v11 rename to messages`,
  createMediaV11: `create table media_attachments_v11 (
    id text primary key not null check (${uuidCheck("id")}),
    message_id text not null references messages(id) on delete cascade check (${uuidCheck("message_id")}),
    direction text not null check (direction in ('OUT','IN')),
    sha256 text not null check (length(sha256) = 64 and sha256 not glob '*[^0-9a-f]*'),
    mime text not null check (mime in ('image/jpeg','image/png','image/webp','audio/webm','audio/mp4')),
    byte_size integer not null check (typeof(byte_size) = 'integer' and byte_size between 1 and 20971520),
    width integer not null check (typeof(width) = 'integer' and width between 1 and 8192),
    height integer not null check (typeof(height) = 'integer' and height between 1 and 8192),
    duration_ms integer check (duration_ms is null or (typeof(duration_ms) = 'integer' and duration_ms between 500 and 300000)),
    expires_at integer check (expires_at is null or (typeof(expires_at) = 'integer' and expires_at between 1 and 9007199254740991)),
    last_access_at integer not null check (typeof(last_access_at) = 'integer' and last_access_at between 0 and 9007199254740991),
    state text not null check (state in ('QUEUED','UPLOADING','FAILED','AWAITING_ACK','READY','EVICTED')),
    attempts integer not null default 0 check (typeof(attempts) = 'integer' and attempts between 0 and 9007199254740991),
    token text check (token is null or (${uuidCheck("token")})),
    lease_until integer check (lease_until is null or (typeof(lease_until) = 'integer' and lease_until between 1 and 9007199254740991)),
    check ((state = 'UPLOADING' and token is not null and lease_until is not null)
      or (state <> 'UPLOADING' and token is null and lease_until is null)),
    check (direction = 'OUT' or expires_at is not null),
    check (direction = 'OUT' or state in ('AWAITING_ACK','READY','EVICTED')),
    check ((mime like 'audio/%') = (duration_ms is not null)),
    check (mime not like 'audio/%' or (width = 1 and height = 1))
  )`,
  copyMediaV11: `insert into media_attachments_v11
    (id, message_id, direction, sha256, mime, byte_size, width, height, duration_ms, expires_at,
      last_access_at, state, attempts, token, lease_until)
    select id, message_id, direction, sha256, mime, byte_size, width, height, null, expires_at,
      last_access_at, state, attempts, token, lease_until from media_attachments`,
  missingMediaV11: `select count(*) as n from (
    select id, message_id, direction, sha256, mime, byte_size, width, height, expires_at,
      last_access_at, state, attempts, token, lease_until from media_attachments
    except
    select id, message_id, direction, sha256, mime, byte_size, width, height, expires_at,
      last_access_at, state, attempts, token, lease_until from media_attachments_v11)`,
  extraMediaV11: `select count(*) as n from (
    select id, message_id, direction, sha256, mime, byte_size, width, height, expires_at,
      last_access_at, state, attempts, token, lease_until from media_attachments_v11
    except
    select id, message_id, direction, sha256, mime, byte_size, width, height, expires_at,
      last_access_at, state, attempts, token, lease_until from media_attachments)`,
  dropMediaV11: `drop table media_attachments`,
  renameMediaV11: `alter table media_attachments_v11 rename to media_attachments`,
  recreateMediaIndex: `create unique index if not exists ux_media_attachments_message
    on media_attachments(message_id)`,

} as const;

export type MessagingStatement = keyof typeof MESSAGING_SQLITE_STATEMENTS;
