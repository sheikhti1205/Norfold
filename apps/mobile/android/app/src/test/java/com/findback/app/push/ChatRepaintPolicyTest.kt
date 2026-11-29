package com.findback.app.push

import org.junit.Assert.*
import org.junit.Test

/**
 * An inline-reply completion may only repaint a wake that is still presented
 * for the bound account. `ChatPushState.isPresented` supplies the live facts;
 * this suite pins the decision itself, so a completion that races a read or an
 * account switch can never put a cleared notification back.
 */
class ChatRepaintPolicyTest {
    private val account = "11111111-1111-4111-8111-111111111111"
    private val other = "44444444-4444-4444-8444-444444444444"
    private val wake = "33333333-3333-4333-8333-333333333333"

    @Test fun `a completion repaints the wake it still presents for the bound account`() {
        assertTrue(repaintAllowed(account, account, wake, setOf("chat:$wake")))
    }

    @Test fun `a read that cleared the wake blocks the repaint`() {
        assertFalse(repaintAllowed(account, account, wake, emptySet()))
        assertFalse(repaintAllowed(account, account, wake, setOf("chat:$other")))
    }

    @Test fun `an account switch blocks the repaint even when the tag survived`() {
        assertFalse(repaintAllowed(other, account, wake, setOf("chat:$wake")))
    }

    @Test fun `an unreadable shade fails closed`() {
        assertFalse(repaintAllowed(account, account, wake, null))
    }

    @Test fun `a wake this state never admitted, or a malformed id, never repaints`() {
        assertFalse(repaintAllowed(account, null, wake, setOf("chat:$wake")))
        assertFalse(repaintAllowed(account, account, "not-a-uuid", setOf("chat:not-a-uuid")))
        assertFalse(repaintAllowed("", "", wake, setOf("chat:$wake")))
    }
}
