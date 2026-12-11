package com.norfold.app

import android.app.Activity
import android.util.Log
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import com.google.android.play.core.appupdate.AppUpdateInfo
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.model.AppUpdateType

/**
 * Google Play's own update flow for the Play-distributed build.
 *
 * The Play build may not install its own updates (policy 9888379), and the
 * direct flavour's engine is not compiled into it. Instead, Play supplies an
 * [AppUpdateInfo] for this installation and runs the download and install
 * itself; this class only decides when to ask. The decision lives in
 * [PlayUpdatePolicy].
 *
 * Why it asks immediately: an older build keeps talking to the same backend
 * with an older client, so the release policy is "update before continuing".
 * The flow is Google's own full-screen UI: the reader cannot keep using the old
 * build while it runs, and Play restarts the app when the install lands.
 *
 * The one escape is the reader's own cancel. A cancel — and a flow Play failed
 * to finish — is remembered for this process so the sheet cannot loop, and the
 * next launch asks again.
 *
 * The sheet is started from `onResume`, never `onCreate`: Play's own docs resume
 * an interrupted immediate update there, and an activity that is not yet
 * resumed has no window for the flow to attach to. Both the manager and the
 * launcher belong to ONE activity instance and are rebound on every `onCreate`
 * and dropped on every `onDestroy`: a result launcher dies with its registry,
 * so reusing the previous instance's one would throw instead of updating.
 */
object PlayUpdateGate {
    private const val TAG = "NorfoldPlayUpdate"

    private var manager: AppUpdateManager? = null
    private var launcher: ActivityResultLauncher<IntentSenderRequest>? = null
    private var offeredVersionCode = 0
    private var settledVersionCode = 0

    /**
     * Bind to this activity instance. Must run before the activity is STARTED,
     * which is why [UpdateRegistrar.register] calls it from `onCreate`.
     */
    @JvmStatic
    fun install(activity: MainActivity) {
        manager = AppUpdateManagerFactory.create(activity.applicationContext)
        launcher = activity.registerForActivityResult(
            ActivityResultContracts.StartIntentSenderForResult(),
        ) { result: ActivityResult -> onFlowResult(result) }
    }

    /** The activity instance is going away; its launcher went with it. */
    @JvmStatic
    fun release() {
        manager = null
        launcher = null
    }

    /** Ask again whenever the activity comes to the foreground. */
    @JvmStatic
    fun resume(activity: MainActivity) {
        if (activity.isFinishing || activity.isDestroyed) return
        val manager = manager ?: return
        val launcher = launcher ?: return
        manager.appUpdateInfo
            .addOnSuccessListener { info: AppUpdateInfo ->
                // The check is async: the activity may be gone by the time
                // Play answers, and a flow started from a dead activity cannot
                // show anything.
                if (activity.isFinishing || activity.isDestroyed) return@addOnSuccessListener
                val code = info.availableVersionCode()
                val offer = PlayUpdatePolicy.shouldOffer(
                    availability = info.updateAvailability(),
                    immediateAllowed = info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE),
                    versionCode = code,
                    settledVersionCode = settledVersionCode,
                )
                if (!offer) return@addOnSuccessListener
                offeredVersionCode = code
                try {
                    val started = manager.startUpdateFlowForResult(
                        info,
                        launcher,
                        AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(),
                    )
                    // False means Play accepted the call but opened nothing, and
                    // no result callback will arrive. Reported, never retried in
                    // a tight loop: the next resume asks once more.
                    if (!started) Log.w(TAG, "in-app update flow reported that it did not start")
                } catch (refused: Exception) {
                    Log.w(TAG, "in-app update flow did not start", refused)
                }
            }
            .addOnFailureListener { failure ->
                Log.w(TAG, "in-app update check failed", failure)
            }
    }

    /** Remember a cancel or a failed flow so this process does not loop. */
    private fun onFlowResult(result: ActivityResult) {
        settledVersionCode = PlayUpdatePolicy.settledVersion(
            offered = offeredVersionCode,
            resultCode = result.resultCode,
            current = settledVersionCode,
        )
        if (result.resultCode != Activity.RESULT_OK) {
            Log.i(TAG, "update flow ended with result ${result.resultCode}; asking again on the next launch")
        }
    }
}
