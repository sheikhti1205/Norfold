package com.findback.app.push

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Binding decides whether what the store held before is cleared.
 *
 * The store enters its clearing branch only when [ChatPushState.bindClears] says
 * so, so this covers all of it: an adoption returns false and the notification
 * cancel, the tap removal and the pending drop never run, while a real switch
 * returns true and clears them.
 */
class ChatPushStateBindTest {
    private val account = "11111111-1111-4111-8111-111111111111"
    private val other = "22222222-2222-4222-8222-222222222222"

    @Test fun `adopting the first account keeps the wake presented while unbound`() {
        // The wake was presented before any session bound and is addressed to this
        // device's token. Clearing it here would lose a message the reader was
        // told about without their ever opening the chat, so the branch that
        // cancels notifications and drops taps must not be entered.
        assertFalse(ChatPushState.bindClears("", account))
    }

    @Test fun `a different account clears what the previous account left`() {
        assertTrue(ChatPushState.bindClears(account, other))
    }

    @Test fun `signing out clears the account that left`() {
        assertTrue(ChatPushState.bindClears(account, null))
    }

    @Test fun `rebinding the same account clears nothing`() {
        assertFalse(ChatPushState.bindClears(account, account))
    }

    @Test fun `an empty store signing out clears nothing`() {
        assertFalse(ChatPushState.bindClears("", null))
    }
}
