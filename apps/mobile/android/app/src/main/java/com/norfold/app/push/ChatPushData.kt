package com.norfold.app.push

import org.json.JSONObject

/**
 * One native chat wake.
 *
 * `sender`, `preview` and `replyToken` are optional presentation fields the
 * server may attach to a connected-conversation message. Every one of them is
 * untrusted input: blank, oversized or multi-line values are dropped here so
 * the presenter only ever receives bounded text.
 *
 * A `CHAT_REQUEST` is a different shape. It names the person asking (a bounded
 * display name) and carries the single-use capability that answers the request,
 * but never the message: `preview` stays absent and a `replyToken` is not
 * accepted even when a server wrongly sends one.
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
    /**
     * Answers a `CHAT_REQUEST` from the shade. The same base64url shape as a
     * reply token, minted for one request and single-use. Never used for a
     * connected message.
     */
    val requestActionToken: String? = null,
    /**
     * Opaque server value the request action must echo back. Treat as an
     * uninterpreted bounded string; it is not assumed to be a UUID.
     */
    val expectedEpoch: String? = null,
) {
    /** Only a connected conversation with a minted token replies inline. */
    val canReply: Boolean
        get() = type == TYPE_CONNECTED && replyToken != null

    /** A request names the asker and carries everything Accept/Decline needs. */
    val canAnswerRequest: Boolean
        get() = type == TYPE_REQUEST && requestActionToken != null && expectedEpoch != null

    companion object {
        const val TYPE_REQUEST = "CHAT_REQUEST"
        const val TYPE_CONNECTED = "CHAT_CONNECTED"
        const val MAX_SENDER_LENGTH = 64
        const val MAX_PREVIEW_LENGTH = 200
        const val MAX_EPOCH_LENGTH = 200

        private val uuid = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

        /**
         * 43 base64url characters: the shape the server mints for a reply token
         * and a request-action token, shared with the comment reply path.
         */
        private val token = Regex("^[A-Za-z0-9_-]{43}$")

        /** The frozen payload format. An unexpected key means a message we do not
         * understand. `sequence` is tolerated only so a sender still emitting the
         * abandoned field cannot break the wake; nothing reads it. `actionUrl` is
         * tolerated for a request and deliberately ignored: the action posts to
         * our own endpoint, never a URL from the payload. */
        private val keys = setOf(
            "type", "recipientId", "conversationId", "notificationId",
            "sender", "preview", "replyToken", "messageId", "sequence",
            "requestActionToken", "expectedEpoch", "actionUrl",
        )

        fun isUuid(value: String?): Boolean = value != null && uuid.matches(value)

        /**
         * An opaque server value: trimmed, non-blank, bounded and free of
         * control characters. Anything else is dropped rather than echoed back.
         */
        private fun expectedEpoch(value: String?): String? {
            val trimmed = value?.trim().orEmpty()
            if (trimmed.isEmpty() || trimmed.length > MAX_EPOCH_LENGTH) return null
            if (trimmed.any { it.isISOControl() }) return null
            return trimmed
        }

        fun fromData(data: Map<String, String>): ChatPushData? {
            if (!keys.containsAll(data.keys)) return null
            val type = data["type"] ?: return null
            if (type != TYPE_REQUEST && type != TYPE_CONNECTED) return null
            val recipient = data["recipientId"] ?: return null
            val conversation = data["conversationId"] ?: return null
            val notification = data["notificationId"] ?: return null
            if (!listOf(recipient, conversation, notification).all { uuid.matches(it) }) return null
            // The wake's message identity, dropped to absent when it is not a
            // uuid. Identity is not content, so a request may keep it.
            val message = data["messageId"]?.trim()?.takeIf { uuid.matches(it) }
            if (type == TYPE_REQUEST) {
                // The asker's name is shown; the message itself is not. A request
                // therefore never accepts `preview` or a reply token even when a
                // server (wrongly) attaches them.
                return ChatPushData(
                    type = type,
                    recipientId = recipient,
                    conversationId = conversation,
                    notificationId = notification,
                    sender = boundedSingleLine(data["sender"], MAX_SENDER_LENGTH),
                    preview = null,
                    replyToken = null,
                    messageId = message,
                    requestActionToken = data["requestActionToken"]?.trim()?.takeIf { token.matches(it) },
                    expectedEpoch = expectedEpoch(data["expectedEpoch"]),
                )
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

/** JSON body for the chat-request Edge Function; token, action and epoch only. */
fun chatRequestActionJson(token: String, action: String, expectedEpoch: String): String {
    val json = JSONObject()
    json.put("token", token)
    json.put("action", action)
    json.put("expectedEpoch", expectedEpoch)
    return json.toString()
}
