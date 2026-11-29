package com.findback.app.push

import android.content.Context
import android.content.Intent
import android.app.NotificationManager
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Cached native admission, NOT a second authentication owner. Every JS route
 * still waits for the canonical authenticated session. One process-wide monitor
 * orders bind/clear, service presentation and tap capture/consume. No tokens,
 * message bodies or sender identities are stored here. */
object ChatPushState {
    const val ACTION_TAP = "com.findback.app.CHAT_TAP"
    private const val PREFS = "findback.chat.push.v1"
    private const val TTL = 24 * 60 * 60 * 1000L

    /** Where a wake went. A lost notification used to leave no trace at all. */
    private const val TAG = "FindbackPush"

    /** How many wakes the cache keeps. Admission evicts to fit instead of
     * refusing, so this bounds memory, never delivery. */
    internal const val CACHE_LIMIT = 512

    private var storageReady = true

    /** One-time population reset shares the delivery/bind monitor. No old tap or
     * background wake can recreate a bound account during/after this clear. */
    @JvmStatic @Synchronized fun resetForDataEpoch(context: Context) {
        storageReady = false
        try {
            NotificationManagerCompat.from(context).cancelAll()
            check(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().commit())
        } finally {
            // A failed wipe must not leave the store latched shut: losing a chat
            // notification is worse than a stale dedupe row.
            storageReady = true
        }
    }

    private fun load(context: Context): JSONObject = JSONObject(
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("state", "{}") ?: "{}")

    private fun save(context: Context, state: JSONObject) {
        check(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("state", state.toString()).commit()) { "Chat notification state unavailable" }
    }

    /**
     * The cached wakes still inside their 24 h window.
     *
     * Deliberately unbounded: the cache's size is an admission policy enforced by
     * [deliver], which evicts instead of refusing, and a throw here used to
     * disable every later wake for the life of the process. A row that cannot be
     * read is dropped rather than allowed to fail the whole cache.
     */
    private fun entries(state: JSONObject): JSONArray {
        val now = System.currentTimeMillis()
        val result = JSONArray()
        val old = state.optJSONArray("seen") ?: JSONArray()
        for (i in 0 until old.length()) {
            val item = try { old.getJSONObject(i) } catch (_: Exception) { continue }
            // A backwards clock change fails closed (never immediately forget a
            // previously presented wake), without allowing an unbounded list.
            val at = try { item.getLong("at") } catch (_: Exception) { continue }
            if (now - at < TTL) result.put(item)
        }
        state.put("seen", result)
        return result
    }

    private fun activeTags(context: Context): Set<String>? = context
        .getSystemService(NotificationManager::class.java)
        ?.activeNotifications?.mapNotNull { it.tag }?.toSet()

    /**
     * Makes room for one more wake by forgetting the oldest cached ones.
     *
     * Eviction is the cache's own policy, not the reader's: a full cache used to
     * drop every later wake silently, which is exactly backwards - a burst of
     * messages is when notifications matter most. Wakes the shade still holds go
     * last, so a stale dedupe row is preferred over re-showing a notification,
     * and the pending tap is never evicted because a cold start needs it.
     */
    private fun reserve(context: Context, seen: JSONArray, pinned: String?) {
        if (seen.length() < CACHE_LIMIT) return
        val active = activeTags(context)
        val entries = ArrayList<Pair<String, Long>>()
        for (i in 0 until seen.length()) {
            val item = try { seen.getJSONObject(i) } catch (_: Exception) { continue }
            val wake = try { item.getString("wake") } catch (_: Exception) { continue }
            val at = try { item.getLong("at") } catch (_: Exception) { continue }
            entries += wake to at
        }
        val held = entries.filter { active?.contains("chat:" + it.first) == true }.map { it.first }.toSet()
        val victims = evictionVictims(entries, held, pinned, seen.length() - CACHE_LIMIT + 1)
        // Nothing safe to forget (the pending tap, or the whole bound): grow by
        // one rather than refuse the message the reader is being told about.
        if (victims.isEmpty()) return
        for (i in seen.length() - 1 downTo 0) {
            val wake = try { seen.getJSONObject(i).getString("wake") } catch (_: Exception) { continue }
            if (wake in victims) seen.remove(i)
        }
    }

    /**
     * Whether binding [accountId] must clear what the store held before.
     *
     * Only a real switch does: a store bound to a different account would show
     * that reader's notifications to this one, and signing out must not leave
     * them behind either. An empty store is not a switch but the first account
     * adopting what the server already presented to this device's token, so its
     * notifications and their taps stay until the reader opens the chat.
     *
     * Kept pure so all three transitions are exercised on the JVM.
     */
    internal fun bindClears(previousAccount: String, nextAccount: String?): Boolean =
        previousAccount.isNotEmpty() && previousAccount != (nextAccount ?: "")

    /**
     * Binds a signed-in account, clearing the previous one's notifications only
     * when the account actually changed.
     *
     * Adoption of the first account is not a switch: waking a fresh install
     * presents the wake the server addressed to its token, and cancelling it here
     * would lose a message the reader was told about without their ever opening
     * the chat - the same loss this store exists to prevent, by another route.
     *
     * The store is closed to delivery for the duration, so a wake cannot slip
     * between the read and the write. It is reopened in `finally`: the latch used
     * to stay shut when any step threw, and every later chat wake was dropped
     * with no log and no notification for the life of the process.
     */
    @JvmStatic @Synchronized fun bind(context: Context, accountId: String?) {
        storageReady = false
        try {
            val state = load(context)
            val seen = entries(state)
            val previous = state.optString("account")
            if (bindClears(previous, accountId)) {
                // Include notifications older than our bounded dedupe cache.
                context.getSystemService(NotificationManager::class.java)?.activeNotifications?.forEach {
                    if (it.tag?.startsWith("chat:") == true) NotificationManagerCompat.from(context).cancel(it.tag, it.id)
                }
                NotificationManagerCompat.from(context)
                    .cancel(NotificationPresenter.CHAT_SUMMARY_TAG, NotificationPresenter.CHAT_SUMMARY_ID)
                state.remove("pending")
                for (i in 0 until seen.length()) {
                    val item = seen.getJSONObject(i)
                    item.remove("tap")
                    NotificationManagerCompat.from(context).cancel("chat:" + item.getString("wake"), 0)
                }
            }
            state.put("account", accountId ?: "")
            save(context, state)
        } finally {
            storageReady = true
        }
    }

    /** One chat notification the shade may still be holding: its wake id, the
     * conversation it belongs to, and the message the wake announced when the
     * server named one. Identity only, no content and no message metadata:
     * whether the conversation is read is decided where the read is. */
    data class PresentedChatNotification(
        val notificationId: String,
        val conversationId: String,
        val messageId: String? = null,
    )

    /**
     * The chat notifications this account still holds for one conversation.
     *
     * Native only reports what is on the device; the screen decides whether the
     * conversation is caught up, because only it knows the read state after the
     * commit. Malformed or foreign ids list nothing, and a wake this account has
     * already read is not listed again: its dedupe entry survives the dismissal
     * so a duplicate wake stays suppressed, but the notification does not.
     */
    @JvmStatic @Synchronized fun presented(
        context: Context,
        accountId: String,
        conversationId: String,
    ): List<PresentedChatNotification> {
        if (!ChatPushData.isUuid(accountId) || !ChatPushData.isUuid(conversationId)) return emptyList()
        val state = load(context)
        if (state.optString("account") != accountId) return emptyList()
        val seen = entries(state)
        val result = ArrayList<PresentedChatNotification>()
        for (i in 0 until seen.length()) {
            val item = seen.getJSONObject(i)
            if (item.optString("conversation") != conversationId) continue
            // A wake the reader has already read is not presented again.
            if (item.optBoolean("dismissed")) continue
            result += PresentedChatNotification(
                item.getString("wake"),
                conversationId,
                // Re-validated on the way out: a stored value that is not a uuid
                // is reported as "not named" rather than trusted.
                item.optString("messageId").takeIf { ChatPushData.isUuid(it) },
            )
        }
        return result
    }

    /** The live lookup [repaintAllowed] decides from, under the state monitor. */
    @JvmStatic @Synchronized fun isPresented(context: Context, notificationId: String): Boolean {
        if (!ChatPushData.isUuid(notificationId)) return false
        val state = load(context)
        val bound = state.optString("account")
        if (bound.isEmpty()) return false
        val seen = entries(state)
        var wakeAccount: String? = null
        for (i in 0 until seen.length()) {
            val item = seen.getJSONObject(i)
            if (item.getString("wake") == notificationId) {
                // A dismissed wake is one the reader has already read; an inline
                // reply completing afterwards must not post it again.
                if (item.optBoolean("dismissed")) return false
                wakeAccount = item.optString("account")
                break
            }
        }
        return repaintAllowed(bound, wakeAccount, notificationId, activeTags(context))
    }

    /**
     * Cancels exactly the notifications a completed read named.
     *
     * Reading is not consuming: the dedupe entry stays, so a later duplicate
     * wake is still suppressed and the tap capability keeps its own lifecycle.
     * Only the OS surface is cancelled, and only for the named wakes that this
     * account owns - a notification posted after the read is never named, so it
     * survives. The entry is marked dismissed so the same read cannot name it
     * twice and an inline reply cannot repaint it. Malformed ids clear nothing.
     * Returns how many were on screen.
     */
    @JvmStatic @Synchronized fun dismiss(context: Context, accountId: String, notificationIds: List<String>): Int {
        if (!ChatPushData.isUuid(accountId) || notificationIds.isEmpty()) return 0
        val state = load(context)
        if (state.optString("account") != accountId) return 0
        val seen = entries(state)
        val known = HashSet<String>()
        for (i in 0 until seen.length()) known += seen.getJSONObject(i).optString("wake")
        val cleared = notificationIds.filter { ChatPushData.isUuid(it) && it in known }.map { "chat:$it" }
        if (cleared.isEmpty()) return 0
        val manager = NotificationManagerCompat.from(context)
        val active = activeTags(context)
        for (tag in cleared) manager.cancel(tag, 0)
        // A summary with no children claims messages that are no longer there.
        if (active == null || active.none { it.startsWith("chat:") && it !in cleared }) {
            manager.cancel(NotificationPresenter.CHAT_SUMMARY_TAG, NotificationPresenter.CHAT_SUMMARY_ID)
        }
        var marked = false
        for (i in 0 until seen.length()) {
            val item = seen.getJSONObject(i)
            if ("chat:" + item.getString("wake") !in cleared) continue
            if (item.optBoolean("dismissed")) continue
            item.put("dismissed", true)
            marked = true
        }
        if (marked) save(context, state)
        return if (active == null) cleared.size else cleared.count { it in active }
    }

    /**
     * Whether a wake addressed to [recipientId] is this device's to present.
     *
     * An unbound store holds no account yet, but the server addressed a token this
     * device owns, so the wake belongs here: dropping it is how a freshly installed
     * device loses every chat notification until the SPA reports a sign-in. A store
     * bound to someone else is a stale token from a previous user on this device,
     * and that is the one case where suppression is right.
     *
     * Kept pure so the rule is exercised on the JVM.
     */
    internal fun wakeAdmitted(boundAccount: String, recipientId: String): Boolean =
        boundAccount.isEmpty() || boundAccount == recipientId

    /** Called before Capacitor sees chat data. Reserve dedupe before notify:
     * a crash may lose one nudge, but cannot replay it after dismissal. At the
     * bound, forget the oldest safe wake rather than suppress the new one. */
    @Synchronized fun deliver(context: Context, push: ChatPushData, onScreen: Boolean, forward: () -> Unit) {
        val wake = push.notificationId
        val conversation = push.conversationId
        if (!storageReady) {
            Log.w(TAG, "chat wake=$wake conversation=$conversation bound=- branch=drop reason=store-not-ready")
            return
        }
        val state = load(context)
        val bound = state.optString("account")
        // Identity only. A wake used to vanish without a trace, so the branch that
        // decided it - and the account state it was decided from - is logged.
        val owner = when {
            bound.isEmpty() -> "unbound"
            bound == push.recipientId -> "self"
            else -> "other"
        }
        if (!wakeAdmitted(bound, push.recipientId)) {
            Log.w(TAG, "chat wake=$wake conversation=$conversation bound=$owner branch=drop")
            return
        }
        val seen = entries(state)
        val duplicate = (0 until seen.length())
            .any { try { seen.getJSONObject(it).optString("wake") } catch (_: Exception) { "" } == wake }
        if (duplicate) {
            Log.i(TAG, "chat wake=$wake conversation=$conversation bound=$owner branch=duplicate")
            if (onScreen) forward()
            return
        }
        reserve(context, seen, state.optJSONObject("pending")?.optString("wake"))
        val tap = UUID.randomUUID().toString()
        val entry = JSONObject().put("wake", push.notificationId).put("account", push.recipientId)
            .put("conversation", push.conversationId).put("at", System.currentTimeMillis()).put("tap", tap)
        // The message this wake announces, so a later read can require that exact
        // message before clearing it. Absent for an older server, which changes
        // nothing: the entry then carries exactly the fields it always did.
        if (push.messageId != null) entry.put("messageId", push.messageId)
        seen.put(entry)
        save(context, state)
        if (onScreen) {
            // This conversation is the visible screen: update in-app state;
            // never stack a duplicate OS notification on top of it.
            Log.i(TAG, "chat wake=$wake conversation=$conversation bound=$owner branch=in-app")
            forward()
            return
        }
        try {
            if (push.type == "CHAT_CONNECTED") {
                NotificationPresenter(context).showChatMessage(push, tap)
            } else {
                NotificationPresenter(context).showChatRequest(push, tap)
            }
        } catch (error: Exception) {
            // Nothing reached the shade, so the reservation must not stand:
            // otherwise the wake is remembered as delivered and a redelivery is
            // dismissed as a duplicate of a notification nobody ever saw.
            seen.remove(seen.length() - 1)
            try { save(context, state) } catch (_: Exception) { }
            throw error
        }
        Log.i(TAG, "chat wake=$wake conversation=$conversation bound=$owner branch=presented")
    }

    /** The exported launcher is not an authority. A tap must match a private,
     * unconsumed capability created by our immutable notification PendingIntent.
     * Arbitrary extras/recipient/conversation supplied by other apps are ignored. */
    @JvmStatic @Synchronized fun capture(context: Context, intent: Intent?): Boolean {
        if (!storageReady) return false
        if (intent?.action != ACTION_TAP) return false
        val uri = intent.data ?: return false
        if (uri.scheme != "findback-chat" || uri.host != "tap" || uri.query != null || uri.fragment != null) return false
        val token = uri.path?.removePrefix("/") ?: return false
        val state = load(context)
        val seen = entries(state)
        for (i in 0 until seen.length()) {
            val item = seen.getJSONObject(i)
            if (item.optString("tap") != token || token.isEmpty()) continue
            if (item.getString("account") != state.optString("account")) return false
            item.remove("tap") // same PendingIntent cannot be replayed
            state.put("pending", JSONObject(item.toString()))
            save(context, state)
            return true
        }
        return false
    }

    @JvmStatic @Synchronized fun take(context: Context, accountId: String): ChatPushData? {
        if (!storageReady) return null
        val state = load(context)
        if (state.optString("account") != accountId) return null
        val pending = state.optJSONObject("pending") ?: return null
        if (pending.optString("account") != accountId || System.currentTimeMillis() - pending.getLong("at") >= TTL) return null
        return ChatPushData.fromData(mapOf("type" to "CHAT_REQUEST", "recipientId" to accountId,
            "conversationId" to pending.getString("conversation"), "notificationId" to pending.getString("wake")))
    }

    /** Acknowledge only after authenticated routing; a cancelled JS effect or
     * WebView reload must not consume the cold tap before it is used. */
    @JvmStatic @Synchronized fun acknowledge(context: Context, accountId: String, wakeId: String) {
        val state = load(context)
        val pending = state.optJSONObject("pending") ?: return
        if (state.optString("account") != accountId || pending.optString("account") != accountId || pending.optString("wake") != wakeId) return
        state.remove("pending")
        save(context, state)
    }
}

/**
 * Whether an inline-reply completion may still repaint a wake.
 *
 * Three facts only: the account this process is bound to, the account the wake
 * was admitted for, and the tags Android currently holds. A completion that
 * arrives after the conversation was read finds its wake gone and must not
 * repost it; one that arrives after an account switch finds a different bound
 * account and must not repost it either. An unreadable shade fails closed,
 * because a repaint that cannot be proven is a notification the user already
 * cleared.
 *
 * Kept as a pure function outside the state object so the decision and its
 * tests never touch Android.
 */
internal fun repaintAllowed(
    boundAccount: String,
    wakeAccount: String?,
    notificationId: String,
    activeTags: Set<String>?,
): Boolean {
    if (boundAccount.isEmpty() || !ChatPushData.isUuid(notificationId)) return false
    if (wakeAccount != boundAccount) return false
    return activeTags?.contains("chat:$notificationId") == true
}

/**
 * Which cached wakes to forget so a new one can be admitted.
 *
 * Victims are the oldest entries first, and a wake the shade no longer holds is
 * preferred over one it still shows: re-presenting a notification is a smaller
 * fault than losing the message the reader is being told about. The pending tap
 * is pinned - a cold start would lose its conversation - so if it is the only
 * thing left the caller grows the cache by one instead.
 *
 * Kept pure and outside the store so eviction is exercised on the JVM.
 */
internal fun evictionVictims(
    entries: List<Pair<String, Long>>,
    held: Set<String>,
    pinned: String?,
    needed: Int,
): List<String> {
    if (needed <= 0) return emptyList()
    val candidates = entries.filter { it.first != pinned }
    val stale = candidates.filter { it.first !in held }.sortedBy { it.second }
    val shown = candidates.filter { it.first in held }.sortedBy { it.second }
    return (stale + shown).take(needed).map { it.first }
}
