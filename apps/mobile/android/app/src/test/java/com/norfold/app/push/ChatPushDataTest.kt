package com.norfold.app.push

import org.junit.Assert.*
import org.junit.Test

class ChatPushDataTest {
    private val data = mapOf("type" to "CHAT_REQUEST",
        "recipientId" to "11111111-1111-4111-8111-111111111111",
        "conversationId" to "22222222-2222-4222-8222-222222222222",
        "notificationId" to "33333333-3333-4333-8333-333333333333")
    private val connected = data + ("type" to "CHAT_CONNECTED")
    private val token = "A".repeat(43)

    @Test fun `only the frozen chat variants and keys parse`() {
        assertNotNull(ChatPushData.fromData(data))
        assertNotNull(ChatPushData.fromData(connected))
        assertNull(ChatPushData.fromData(data + ("type" to "CHAT_UNKNOWN")))
        assertNull(ChatPushData.fromData(data + ("body" to "private")))
        assertNull(ChatPushData.fromData(data + ("conversationId" to "../signin")))
        assertNull(ChatPushData.fromData(data - "recipientId"))
        assertNull(PushData.fromData(data + ("url" to "https://findbackapp.social/r/p1") + ("postId" to "p1")))
    }

    @Test fun `the presentation fields parse on a connected message`() {
        val push = ChatPushData.fromData(connected + ("sender" to "Amina") +
            ("preview" to "Are you still there?") + ("replyToken" to token))!!
        assertEquals("CHAT_CONNECTED", push.type)
        assertEquals("Amina", push.sender)
        assertEquals("Are you still there?", push.preview)
        assertEquals(token, push.replyToken)
        assertTrue(push.canReply)
    }

    @Test fun `missing optional fields fall back to no content`() {
        val push = ChatPushData.fromData(connected)!!
        assertNull(push.sender)
        assertNull(push.preview)
        assertNull(push.replyToken)
        assertFalse(push.canReply)
    }

    @Test fun `a request keeps the asker's name but never the message or a reply token`() {
        val push = ChatPushData.fromData(data + ("sender" to "Amina") +
            ("preview" to "hello") + ("replyToken" to token))!!
        assertEquals("Amina", push.sender)
        assertNull(push.preview)
        assertNull(push.replyToken)
        assertFalse(push.canReply)
    }

    @Test fun `oversized blank or multi-line values are dropped, not shown`() {
        val oversized = ChatPushData.fromData(connected + ("sender" to "a".repeat(65)) +
            ("preview" to "p".repeat(201)))!!
        assertNull(oversized.sender)
        assertNull(oversized.preview)
        val multiline = ChatPushData.fromData(connected + ("sender" to "Amina\nBola") +
            ("preview" to "line one\nline two"))!!
        assertNull(multiline.sender)
        assertNull(multiline.preview)
        val blank = ChatPushData.fromData(connected + ("sender" to "   ") + ("preview" to ""))!!
        assertNull(blank.sender)
        assertNull(blank.preview)
    }

    @Test fun `a value at the exact limit is kept`() {
        val push = ChatPushData.fromData(connected + ("sender" to "a".repeat(64)) +
            ("preview" to "p".repeat(200)))!!
        assertEquals("a".repeat(64), push.sender)
        assertEquals("p".repeat(200), push.preview)
    }

    @Test fun `a malformed reply token never becomes an action`() {
        val malformed = listOf(
            "A".repeat(42),
            "A".repeat(44),
            "A".repeat(42) + "!",
            "A".repeat(43).replace('A', '+'),
            "A".repeat(43).replace('A', '/'),
            "",
        )
        for (value in malformed) {
            assertNull(ChatPushData.fromData(connected + ("replyToken" to value))!!.replyToken)
        }
        assertEquals(token, ChatPushData.fromData(connected + ("replyToken" to " $token "))!!.replyToken)
    }

    @Test fun `the chat reply body carries the token, text and id`() {
        val json = chatReplyRequestJson("tok", "say \"hi\"\nnow", "m1")
        assertTrue(json.contains("\"token\":\"tok\""))
        assertTrue(json.contains("\"messageId\":\"m1\""))
        assertTrue(json.contains("say \\\"hi\\\"\\nnow"))
    }

    @Test fun `a sequence key is tolerated and ignored`() {
        // The field was abandoned: a sender still emitting it must not break
        // the wake, and nothing in the client reads it.
        val push = ChatPushData.fromData(connected + ("sequence" to "42"))!!
        assertEquals(ChatPushData.TYPE_CONNECTED, push.type)
        assertNull(push.preview)
        assertNotNull(ChatPushData.fromData(data + ("sequence" to "42")))
        // Any other unknown key is still rejected.
        assertNull(ChatPushData.fromData(connected + ("event_sequence" to "42")))
    }

    @Test fun `the wake message id parses and is optional`() {
        val message = "44444444-4444-4444-8444-444444444444"
        assertEquals(message, ChatPushData.fromData(connected + ("messageId" to message))!!.messageId)
        // An older server omits it and must keep working exactly as before.
        assertNull(ChatPushData.fromData(connected)!!.messageId)
        assertNull(ChatPushData.fromData(data)!!.messageId)
        // A request keeps the asker's name and its wake identity, never the
        // message itself.
        val request = ChatPushData.fromData(data + ("messageId" to message) +
            ("sender" to "Amina") + ("preview" to "hello"))!!
        assertEquals(message, request.messageId)
        assertEquals("Amina", request.sender)
        assertNull(request.preview)
    }

    @Test fun `a malformed message id is dropped, never guessed`() {
        // The same convention the reply token follows: an optional field that
        // does not hold its shape falls back to absent, so nothing that reads it
        // is handed a value it cannot verify.
        val malformed = listOf(
            "",
            "   ",
            "not-a-uuid",
            "../signin",
            "44444444-4444-4444-8444-44444444444",
            "44444444-4444-4444-8444-4444444444444",
            "44444444-4444-4444-8444-44444444ZZZZ",
        )
        for (value in malformed) {
            assertNull(ChatPushData.fromData(connected + ("messageId" to value))!!.messageId)
        }
        val message = "44444444-4444-4444-8444-444444444444"
        assertEquals(message, ChatPushData.fromData(connected + ("messageId" to " $message "))!!.messageId)
    }

    @Test fun `an unknown key still rejects a payload that names its message`() {
        // Accepting the new field must not open the allowlist: a build that does
        // not understand the rest of a payload still refuses the whole wake.
        val message = "44444444-4444-4444-8444-444444444444"
        assertNull(ChatPushData.fromData(connected + ("messageId" to message) + ("body" to "private")))
        assertNull(ChatPushData.fromData(connected + ("messageId" to message) + ("event_sequence" to "42")))
    }
}
