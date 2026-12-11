package com.norfold.app

import android.app.Activity
import com.google.android.play.core.install.model.UpdateAvailability
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The gate's decision table, with no Play services and no Activity.
 *
 * The three states Play can report are covered, plus the settled version that
 * keeps the sheet from reopening after a cancel.
 */
class PlayUpdatePolicyTest {
    private val declined = 101093

    private fun offer(
        availability: Int = UpdateAvailability.UPDATE_AVAILABLE,
        immediateAllowed: Boolean = true,
        versionCode: Int = 101093,
        settledVersionCode: Int = 0,
    ) = PlayUpdatePolicy.shouldOffer(availability, immediateAllowed, versionCode, settledVersionCode)

    @Test fun offersAnAvailableImmediateUpdate() {
        assertTrue(offer())
    }

    @Test fun ignoresAnUpdateThatIsNotAvailable() {
        assertFalse(offer(availability = UpdateAvailability.UPDATE_NOT_AVAILABLE))
    }

    @Test fun ignoresAnUpdateThatDoesNotAllowAnImmediateFlow() {
        assertFalse(offer(immediateAllowed = false))
    }

    @Test fun resumesAFlexibleOnlyUpdateThatIsAlreadyInProgress() {
        // Progress reported by Play outranks the immediate-only test: the flow
        // has already started and Play's docs say to resume it.
        assertTrue(
            offer(
                availability = UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS,
                immediateAllowed = false,
            ),
        )
    }

    @Test fun offersAgainWhenTheUpdateIsNewerThanTheSettledOne() {
        assertTrue(offer(settledVersionCode = 101092))
    }

    @Test fun doesNotReopenTheSameVersionInOneProcess() {
        assertFalse(offer(versionCode = declined, settledVersionCode = declined))
    }

    @Test fun aCancelIsRemembered() {
        assertEquals(declined, PlayUpdatePolicy.settledVersion(declined, Activity.RESULT_CANCELED, 0))
    }

    @Test fun aFailedFlowIsRememberedTooSoItCannotLoop() {
        // androidx.activity.result.ActivityResult.RESULT_IN_APP_UPDATE_FAILED
        assertEquals(declined, PlayUpdatePolicy.settledVersion(declined, 1, 0))
    }

    @Test fun successSettlesNothing() {
        assertEquals(101092, PlayUpdatePolicy.settledVersion(declined, Activity.RESULT_OK, 101092))
    }

    @Test fun aLaterFlowReplacesAnEarlierSettledVersion() {
        assertEquals(
            101094,
            PlayUpdatePolicy.settledVersion(offered = 101094, resultCode = Activity.RESULT_CANCELED, current = declined),
        )
    }
}
