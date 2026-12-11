package com.norfold.app

import android.app.Activity
import com.google.android.play.core.install.model.UpdateAvailability

/**
 * The decision half of [PlayUpdateGate].
 *
 * Play Core decides what is available; this decides what to do about it. It is
 * kept apart from the manager and the launcher so every branch can be covered
 * by a JVM test, without Play services, an Activity or a device. The values are
 * the Play Core constants the gate passes in.
 */
object PlayUpdatePolicy {
    /**
     * True when this [AppUpdateInfo] must open the immediate flow right now.
     *
     * Two states qualify: a fresh `UPDATE_AVAILABLE` that allows an immediate
     * flow, and `DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS`, which Play's own docs
     * say must be resumed as soon as the activity is back. Anything else — no
     * update, a flexible-only update, a stale check — stays out of the way.
     *
     * `versionCode` is whatever Play reports. It is only an arbitrary value
     * when nothing is available, and that case has already returned, so the
     * comparison never turns a "no update" answer into a suppression.
     */
    fun shouldOffer(
        availability: Int,
        immediateAllowed: Boolean,
        versionCode: Int,
        settledVersionCode: Int,
    ): Boolean {
        val resuming = availability == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS
        val available = availability == UpdateAvailability.UPDATE_AVAILABLE
        if (!resuming && !(available && immediateAllowed)) return false
        return versionCode != settledVersionCode
    }

    /**
     * The version this process stops offering after a flow returns.
     *
     * A reader's cancel and a failed download/install are both recorded. They
     * are different causes but the same moment: Play has just handed the app
     * back, `onResume` runs again, and re-opening the sheet there would loop.
     * The memory lasts until the process ends, so the next launch asks again
     * and an old build is never silently left alone.
     */
    fun settledVersion(offered: Int, resultCode: Int, current: Int): Int =
        if (resultCode == Activity.RESULT_OK) current else offered
}
