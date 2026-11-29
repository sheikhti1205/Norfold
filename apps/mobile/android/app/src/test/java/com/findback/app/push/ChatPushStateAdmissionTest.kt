package com.findback.app.push

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A wake is addressed to a registration token, and a fresh install holds that
 * token before any session has reported an account. Refusing those wakes is how
 * the device went silent, so an unbound store presents them; only a store bound
 * to a different account - a stale token from a previous user - drops them.
 */
class ChatPushStateAdmissionTest {
    private val account = "11111111-1111-4111-8111-111111111111"
    private val other = "22222222-2222-4222-8222-222222222222"

    @Test fun `an unbound store admits the wake it was addressed`() {
        assertTrue(ChatPushState.wakeAdmitted("", account))
    }

    @Test fun `the bound account admits its own wakes`() {
        assertTrue(ChatPushState.wakeAdmitted(account, account))
    }

    @Test fun `a store bound to another account drops the wake`() {
        assertFalse(ChatPushState.wakeAdmitted(account, other))
    }
}
