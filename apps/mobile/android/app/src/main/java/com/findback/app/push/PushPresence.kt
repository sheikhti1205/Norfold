package com.findback.app.push

/**
 * Which conversations the SPA is actually showing.
 *
 * The FCM thread must never read `WebView.url` (the WebView is not thread
 * safe), so JS reports the visible conversations here through the
 * `FindbackNotifications` plugin. "Foreground" alone means "some Norfold screen
 * is open", which is too coarse: only the pushed conversation itself being on
 * screen may suppress its notification.
 *
 * A report is a visibility fact, never a read. JS decides what is visible from
 * the router, the dock and the modal layer on top of them, and anything unknown
 * - malformed, foreign, stale or simply absent - fails open to "nothing
 * visible", so a report can only ever present a notification, never hide one
 * the reader cannot see. Dismissal stays in the read path.
 *
 * The matching is a pure function of (visible ids, conversation, foreground) so
 * it is exercised on the JVM without an Android runtime.
 */
object PushPresence {
    /** An id list longer than this is not a report we trust. */
    private const val MAX_VISIBLE = 16

    /**
     * Conversations the visible screen is showing: the router's thread and, at
     * most, one open dock window. Empty means "no specific conversation is
     * visible", which never suppresses a notification.
     */
    @Volatile
    var visibleConversations: List<String> = emptyList()
        private set

    /**
     * Stores the ids JS reported and returns what was stored. Entries are
     * trimmed and lowercased, anything that is not a conversation id is dropped,
     * duplicates are folded, and an absurdly long list is cut. Every rejected
     * value simply stops suppressing.
     */
    @JvmStatic fun setVisible(values: List<String>?): List<String> {
        val cleaned = values.orEmpty()
            .map { it.trim().lowercase() }
            .filter { ChatPushData.isUuid(it) }
            .distinct()
            .take(MAX_VISIBLE)
        visibleConversations = cleaned
        return cleaned
    }

    /**
     * True only when the foreground app is showing exactly this conversation.
     *
     * Exact id equality, never a prefix. A background app, an empty report or an
     * empty conversation id never suppresses.
     */
    @JvmStatic fun isChatOpen(visible: List<String>?, conversationId: String?, foreground: Boolean): Boolean {
        if (!foreground) return false
        val conversation = conversationId?.trim()?.lowercase().orEmpty()
        if (!ChatPushData.isUuid(conversation)) return false
        return visible.orEmpty().any { it == conversation }
    }
}
