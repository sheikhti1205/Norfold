package com.findback.app.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/**
 * The copy rule for one chat notification, including the version a locked
 * device may render. The fallbacks are the generic strings the app shipped
 * before the server supplied sender/preview, so an older server keeps working.
 */
class ChatNotificationContentTest {

    private fun content(sender: String? = null, preview: String? = null) = chatNotificationContent(
        sender = sender,
        preview = preview,
        fallbackTitle = "New message",
        fallbackBody = "Open Norfold to read it.",
        appName = "Norfold",
        privateBody = "New message",
    )

    @Test
    fun `the sender and preview are shown when present`() {
        val copy = content("Amina", "Are you still there?")
        assertEquals("Amina", copy.title)
        assertEquals("Are you still there?", copy.body)
    }

    @Test
    fun `a missing sender or preview falls back to the generic copy`() {
        assertEquals("New message", content(null, "hi").title)
        assertEquals("Open Norfold to read it.", content("Amina", null).body)
        assertEquals("New message", content("", "hi").title)
        assertEquals("Open Norfold to read it.", content("Amina", "").body)
    }

    @Test
    fun `the public version never carries the sender or the message`() {
        val copy = content("Amina", "Are you still there?")
        assertEquals("Norfold", copy.publicTitle)
        assertEquals("New message", copy.publicBody)
        assertFalse(copy.publicBody.contains("Are you"))
        assertFalse(copy.publicTitle.contains("Amina"))
    }
}
