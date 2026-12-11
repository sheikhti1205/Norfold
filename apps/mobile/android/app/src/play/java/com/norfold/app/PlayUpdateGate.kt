package com.norfold.app

import android.app.Activity
import android.util.Log
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import com.google.android.play.core.appupdate.AppUpdateInfo
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.UpdateAvailability

/**
 * Google Play's own update flow for the Play-distributed build.
 *
 * The Play build may not install its own updates (policy 9888379), and the
 * direct flavour's engine is not compiled into it. Instead, Play supplies an
 * [AppUpdateInfo] for this installation and runs the download and install
 * itself; this class only decides when to ask.
 *
 * Why it asks immediately: an older build keeps talking to the same backend
 * with an older client, so the release policy is "update before continuing".
 * The flow is Google's own full-screen UI: the reader cannot keep using the
 * old build while it runs, and Play restarts the app when the install lands.
 *
 * The one escape is the reader's own cancel. A cancellation is remembered for
 * this process so the flow is not reopened in a loop, but the next launch
 * asks again — the build stays unsupported until it is updated.
 *
 * The sheet is started from `onResume`, never `onCreate`: Play's own docs
 * resume an interrupted immediate update there, and an activity that is not
 * yet resumed has no window for the flow to attach to.
 */
object PlayUpdateGate {
    private const val TAG = "NorfoldPlayUpdate"

    private var manager: AppUpdateManager? = null
    private var launcher: ActivityResultLauncher<IntentSenderRequest>? = null
    private var offeredVersionCode = 0
    private var declinedVersionCode = 0

    /**
     * Register the result launcher. Must run before the activity is STARTED,
     * which is why [UpdateRegistrar.register] calls it from `onCreate`.
     */
    @JvmStatic
    fun install(activity: MainActivity) {
        if (launcher != null) return
        manager = AppUpdateManagerFactory.create(activity.applicationContext)
        launcher = activity.registerForActivityResult(
            ActivityResultContracts.StartIntentSenderForResult(),
        ) { result ->
            if (result.resultCode != Activity.RESULT_OK) {
                // Cancelled or failed: remember this build so the same process
                // does not reopen the sheet, and let the reader reach the app.
                // The next launch offers it again.
                declinedVersionCode = offeredVersionCode
            }
        }
    }

    /** Ask again whenever the activity comes to the foreground. */
    @JvmStatic
    fun resume(activity: MainActivity) {
        val manager = manager ?: return
        val launcher = launcher ?: return
        manager.appUpdateInfo
            .addOnSuccessListener { info: AppUpdateInfo ->
                val code = info.availableVersionCode()
                if (code != 0 && code == declinedVersionCode) return@addOnSuccessListener
                val resuming = info.updateAvailability() ==
                    UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS
                val available = info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE
                if (!resuming && !(available && info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE))) {
                    return@addOnSuccessListener
                }
                offeredVersionCode = code
                try {
                    manager.startUpdateFlowForResult(
                        info,
                        launcher,
                        AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(),
                    )
                } catch (refused: Exception) {
                    // A flow that cannot start is reported, never retried in a
                    // tight loop: Play only opens one flow per AppUpdateInfo.
                    Log.w(TAG, "in-app update flow did not start", refused)
                }
            }
            .addOnFailureListener { failure ->
                Log.w(TAG, "in-app update check failed", failure)
            }
    }
}
