package com.norfold.app.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The Android producer half of a message request: the asker's bounded name and
 * the single-use capability that answers it. The message itself is never part of
 * a request payload, and a request never becomes an inline reply.
 */
class ChatRequestActionTest {
    private val data = mapOf(
        "type" to "CHAT_REQUEST",
        "recipientId" to "11111111-1111-4111-8111-111111111111",
        "conversationId" to "22222222-2222-4222-8222-222222222222",
        "notificationId" to "33333333-3333-4333-8333-333333333333",
    )
    private val token = "A".repeat(43)

    @Test fun `a request with a name, token and epoch can be answered`() {
        val push = ChatPushData.fromData(
            data + ("sender" to "Amina") +
                ("requestActionToken" to token) +
                ("expectedEpoch" to "2026-12-03T10:00:00.approval") +
                ("preview" to "never shown"),
        )!!
        assertEquals("Amina", push.sender)
        assertNull(push.preview)
        assertNull(push.replyToken)
        assertFalse(push.canReply)
        assertTrue(push.canAnswerRequest)
    }

    @Test fun `a request without a token cannot be answered`() {
        val push = ChatPushData.fromData(data + ("sender" to "Amina") + ("expectedEpoch" to "e1"))!!
        assertNull(push.requestActionToken)
        assertFalse(push.canAnswerRequest)
    }

    @Test fun `a blank or oversized epoch is dropped`() {
        val blank = ChatPushData.fromData(data + ("requestActionToken" to token) + ("expectedEpoch" to "   "))!!
        assertNull(blank.expectedEpoch)
        assertFalse(blank.canAnswerRequest)

        val oversized = ChatPushData.fromData(
            data + ("requestActionToken" to token) + ("expectedEpoch" to "e".repeat(201)),
        )!!
        assertNull(oversized.expectedEpoch)
        assertFalse(oversized.canAnswerRequest)

        val atLimit = ChatPushData.fromData(
            data + ("requestActionToken" to token) + ("expectedEpoch" to "e".repeat(200)),
        )!!
        assertEquals("e".repeat(200), atLimit.expectedEpoch)
        assertTrue(atLimit.canAnswerRequest)
    }

    @Test fun `a control character in the epoch is rejected`() {
        val push = ChatPushData.fromData(
            data + ("requestActionToken" to token) + ("expectedEpoch" to "e1\u0000e2"),
        )!!
        assertNull(push.expectedEpoch)
        assertFalse(push.canAnswerRequest)
    }

    @Test fun `a malformed request token never becomes an action`() {
        val push = ChatPushData.fromData(
            data + ("requestActionToken" to "A".repeat(42)) + ("expectedEpoch" to "e1"),
        )!!
        assertNull(push.requestActionToken)
        assertFalse(push.canAnswerRequest)
    }

    @Test fun `the request action body carries the token, action and epoch`() {
        val json = chatRequestActionJson("tok", "ACCEPT", "e\"1\"\n2")
        assertTrue(json.contains("\"token\":\"tok\""))
        assertTrue(json.contains("\"action\":\"ACCEPT\""))
        assertTrue(json.contains("\"expectedEpoch\":\"e\\\"1\\\"\\n2\""))
    }
}
