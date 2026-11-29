package com.findback.app.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The chat-reply endpoint answers with reasons the shade must not flatten into
 * "failed": a wait, a finished day, a standing restriction and a spent token
 * are four different things, and only one of them is worth a retry button.
 */
class ChatReplyOutcomeTest {

    @Test
    fun `an accepted reply is sent and retires the action`() {
        assertEquals(ChatReplyResult(ReplyOutcome.Sent, false), chatReplyOutcomeFor(200, null, null))
        assertEquals(ChatReplyResult(ReplyOutcome.Sent, false), chatReplyOutcomeFor(204, null, null))
    }

    @Test
    fun `a malformed request is not retryable`() {
        assertEquals(ChatReplyResult(ReplyOutcome.Failed, false), chatReplyOutcomeFor(400, "invalid", null))
    }

    @Test
    fun `a restricted account keeps the standing copy, never a retry`() {
        assertEquals(ChatReplyResult(ReplyOutcome.Restricted, false), chatReplyOutcomeFor(403, "account_restricted", null))
        // A stray retry-after must not turn standing into a wait.
        assertEquals(ChatReplyResult(ReplyOutcome.Restricted, false), chatReplyOutcomeFor(403, "account_restricted", 30))
    }

    @Test
    fun `an unavailable conversation is a failure, not an account restriction`() {
        assertEquals(
            ChatReplyResult(ReplyOutcome.Failed, false),
            chatReplyOutcomeFor(403, "conversation_unavailable", null),
        )
    }

    @Test
    fun `a spent token fails without inviting the same request again`() {
        assertEquals(ChatReplyResult(ReplyOutcome.Failed, false), chatReplyOutcomeFor(409, "used", null))
    }

    @Test
    fun `the rate limit is a wait that keeps the reply action`() {
        assertEquals(ChatReplyResult(ReplyOutcome.TooFast(30), true), chatReplyOutcomeFor(429, "rate_limited", 30))
        assertEquals(ChatReplyResult(ReplyOutcome.TooFast(45), true), chatReplyOutcomeFor(429, "rate_limited", 45))
        // No usable header falls back to the clock's own interval.
        assertEquals(ChatReplyResult(ReplyOutcome.TooFast(30), true), chatReplyOutcomeFor(429, null, null))
    }

    @Test
    fun `the day's ceiling is not a wait`() {
        assertEquals(ChatReplyResult(ReplyOutcome.DailyLimit, false), chatReplyOutcomeFor(429, "daily_limit", null))
        assertEquals(ChatReplyResult(ReplyOutcome.DailyLimit, false), chatReplyOutcomeFor(429, "daily_limit", 30))
    }

    @Test
    fun `a server fault is retryable`() {
        assertEquals(ChatReplyResult(ReplyOutcome.Failed, true), chatReplyOutcomeFor(500, null, null))
        assertEquals(ChatReplyResult(ReplyOutcome.Failed, true), chatReplyOutcomeFor(503, null, null))
        assertEquals(ChatReplyResult(ReplyOutcome.Failed, true), chatReplyOutcomeFor(502, "invalid", null))
    }

    @Test
    fun `the retry-after header is parsed and bounds the wait`() {
        assertEquals(45, retryAfterSecondsFrom("45"))
        assertEquals(
            ChatReplyResult(ReplyOutcome.TooFast(45), true),
            chatReplyOutcomeFor(429, "rate_limited", retryAfterSecondsFrom(" 45 ")),
        )
        assertNull(retryAfterSecondsFrom("soon"))
        assertEquals(
            ChatReplyResult(ReplyOutcome.TooFast(30), true),
            chatReplyOutcomeFor(429, "rate_limited", retryAfterSecondsFrom("soon")),
        )
        // A zero or negative header is not an interval.
        assertNull(retryAfterSecondsFrom("0"))
        assertTrue(chatReplyOutcomeFor(429, "rate_limited", retryAfterSecondsFrom("0")).retryable)
    }
}
