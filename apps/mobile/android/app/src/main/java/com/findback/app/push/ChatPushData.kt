package com.findback.app.push

import org.json.JSONObject

/**
 * One native chat wake.
 *
 * `sender`, `preview` and `replyToken` are optional presentation fields the
 * server may attach to a connected-conversation message. Every one of them is
 * untrusted input: blank, oversized or multi-line values are dropped here so
 * the presenter only ever receives bounded text, and a `CHAT_REQUEST` can never
 * carry content even when a server wrongly sends it.
 */
data class ChatPushData(
    val type: String,
    val recipientId: String,
    val conversationId: String,
    val notificationId: String,
    val sender: String? = null,
    val preview: String? = null,
    val replyToken: String? = null,
    /**
     * The message this wake announces, when the server names it. Identity only:
     * it lets a later read require that exact message before clearing the
     * notification. `null` for an older server that omits it, which keeps every
     * existing behaviour intact.
     */
    val messageId: String? = null,
) {
    /** Only a connected conversation with a minted token replies inline. */
    val canReply: Boolean
        get() = type == TYPE_CONNECTED && replyToken != null

    companion object {
        const val TYPE_REQUEST = "CHAT_REQUEST"
        const val TYPE_CONNECTED = "CHAT_CONNECTED"
        const val MAX_SENDER_LENGTH = 64
        const val MAX_PREVIEW_LENGTH = 200

        private val uuid = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

        /**
         * 43 base64url characters: the shape the server mints for a reply token,
         * shared with the comment reply path.
         */
        private val token = Regex("^[A-Za-z0-9_-]{43}$")

        /** The frozen payload format. An unexpected key means a message we do not
         * understand. `sequence` is tolerated only so a sender still emitting the
         * abandoned field cannot break the wake; nothing reads it. */
        private val keys = setOf(
            "type", "recipientId", "conversationId", "notificationId",
            "sender", "preview", "replyToken", "messageId", "sequence",
        )

        fun isUuid(value: String?): Boolean = value != null && uuid.matches(value)

        fun fromData(data: Map<String, String>): ChatPushData? {
            if (!keys.containsAll(data.keys)) return null
            val type = data["type"] ?: return null
            if (type != TYPE_REQUEST && type != TYPE_CONNECTED) return null
            val recipient = data["recipientId"] ?: return null
            val conversation = data["conversationId"] ?: return null
            val notification = data["notificationId"] ?: return null
            if (!listOf(recipient, conversation, notification).all { uuid.matches(it) }) return null
            // The wake's message identity, dropped to absent when it is not a
            // uuid. Identity is not content, so a request may keep it even
            // though a request never exposes sender, preview or a reply token.
            val message = data["messageId"]?.trim()?.takeIf { uuid.matches(it) }
            // A request is content-free by contract, not by convention: a server
            // that (wrongly) attaches sender/preview/token cannot widen it here.
            if (type == TYPE_REQUEST) {
                return ChatPushData(type, recipient, conversation, notification, messageId = message)
            }
            return ChatPushData(
                type = type,
                recipientId = recipient,
                conversationId = conversation,
                notificationId = notification,
                sender = boundedSingleLine(data["sender"], MAX_SENDER_LENGTH),
                preview = boundedSingleLine(data["preview"], MAX_PREVIEW_LENGTH),
                replyToken = data["replyToken"]?.trim()?.takeIf { token.matches(it) },
                messageId = message,
            )
        }
    }
}

/**
 * Bounded single-line display text, or null when the value is blank, longer
 * than [max], or carries a line break. Dropping is deliberate: a truncated
 * sender or a wrapped preview would still be content the server never vouched
 * for.
 */
fun boundedSingleLine(value: String?, max: Int): String? {
    val trimmed = value?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed.length > max) return null
    if (trimmed.any { it == '\n' || it == '\r' }) return null
    return trimmed
}

/** JSON body for the chat-reply Edge Function; token, text and id only. */
fun chatReplyRequestJson(replyToken: String, text: String, messageId: String): String {
    val json = JSONObject()
    json.put("token", replyToken)
    json.put("text", text)
    json.put("messageId", messageId)
    return json.toString()
}
