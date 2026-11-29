package com.findback.app.push

import org.junit.Assert.*
import org.junit.Test

class PushPresenceTest {
    private val conversation = "22222222-2222-4222-8222-222222222222"
    private val other = "44444444-4444-4444-8444-444444444444"

    @Test fun `a visible conversation suppresses its own chat push`() {
        assertTrue(PushPresence.isChatOpen(listOf(conversation), conversation, true))
    }

    @Test fun `a different conversation never suppresses`() {
        assertFalse(PushPresence.isChatOpen(listOf(other), conversation, true))
    }

    @Test fun `a prefix is not the conversation`() {
        // Exact id equality: a shorter or longer string is a different thread.
        assertFalse(PushPresence.isChatOpen(listOf("22222222-2222-4222-8222-22222222222"), conversation, true))
        assertFalse(PushPresence.isChatOpen(listOf("$conversation-extra"), conversation, true))
    }

    @Test fun `a background app never suppresses`() {
        assertFalse(PushPresence.isChatOpen(listOf(conversation), conversation, false))
    }

    @Test fun `no report never suppresses`() {
        assertFalse(PushPresence.isChatOpen(null, conversation, true))
        assertFalse(PushPresence.isChatOpen(emptyList(), conversation, true))
    }

    @Test fun `an empty or malformed conversation id never suppresses`() {
        assertFalse(PushPresence.isChatOpen(listOf(conversation), "", true))
        assertFalse(PushPresence.isChatOpen(listOf(conversation), null, true))
        assertFalse(PushPresence.isChatOpen(listOf(conversation), "   ", true))
        assertFalse(PushPresence.isChatOpen(listOf("not-a-uuid"), "not-a-uuid", true))
    }

    @Test fun `the router thread and one dock window both suppress themselves`() {
        val visible = listOf(conversation, other)
        assertTrue(PushPresence.isChatOpen(visible, conversation, true))
        assertTrue(PushPresence.isChatOpen(visible, other, true))
        val third = "55555555-5555-4555-8555-555555555555"
        assertFalse(PushPresence.isChatOpen(visible, third, true))
    }

    @Test fun `a report is trimmed, folded and normalized`() {
        val stored = PushPresence.setVisible(listOf("  ${conversation.uppercase()}  "))
        assertEquals(listOf(conversation), stored)
        assertEquals(listOf(conversation), PushPresence.visibleConversations)
        assertTrue(PushPresence.isChatOpen(stored, conversation.uppercase(), true))
    }

    @Test fun `a malformed report fails open to no screen`() {
        assertEquals(emptyList<String>(), PushPresence.setVisible(null))
        assertEquals(emptyList<String>(), PushPresence.visibleConversations)
        // A path, a url or any other non-id is not a conversation we can match.
        assertEquals(emptyList<String>(), PushPresence.setVisible(listOf("/chats/$conversation")))
        assertEquals(emptyList<String>(), PushPresence.setVisible(listOf("https://findbackapp.social/chats/$conversation")))
        // One bad slot does not remove the good ones.
        assertEquals(listOf(conversation), PushPresence.setVisible(listOf("", conversation, "nope")))
    }

    @Test fun `duplicates fold and an absurd list is cut`() {
        assertEquals(listOf(conversation), PushPresence.setVisible(listOf(conversation, conversation, " $conversation")))
        val many = (1..40).map { String.format("%08x-0000-4000-8000-000000000000", it) }
        assertEquals(16, PushPresence.setVisible(many).size)
        // Whatever survived is still what the service matches on.
        assertTrue(PushPresence.isChatOpen(PushPresence.visibleConversations, PushPresence.visibleConversations.first(), true))
    }

    @Test fun `an empty report clears what was there`() {
        PushPresence.setVisible(listOf(conversation))
        assertTrue(PushPresence.isChatOpen(PushPresence.visibleConversations, conversation, true))
        PushPresence.setVisible(emptyList())
        assertFalse(PushPresence.isChatOpen(PushPresence.visibleConversations, conversation, true))
    }
}
