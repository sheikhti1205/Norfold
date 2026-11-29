package com.findback.app

import android.app.Activity
import android.app.Application
import android.os.Bundle
import com.findback.app.push.PushChannels
import com.findback.app.push.PushPresence
import org.maplibre.android.MapLibre

/**
 * Tracks whether any Norfold activity is currently started.
 *
 * The FCM service must distinguish a foreground app (where the JS layer shows
 * the event) from a warm app sitting in the background (where no activity is
 * started and a system notification is required). Capacitor's static plugin
 * instance reflects bridge/WebView existence, not foreground state, so this
 * lifecycle signal is the authoritative one.
 *
 * Presence only. Being in the app, or returning to the conversation it last
 * showed, is not a read: dismissing a notification belongs to the read path in
 * `FindbackNotifications`, so resuming cannot clear one nobody has seen.
 */
class FindbackApp : Application() {

    override fun onCreate() {
        super.onCreate()
        MapLibre.getInstance(this)
        mapLibreInitialized = true
        // Create the category channels up front so Android Settings shows them
        // before the first push arrives.
        PushChannels.ensureCreated(this)
        registerActivityLifecycleCallbacks(
            object : ActivityLifecycleCallbacks {
                var startedActivities = 0

                override fun onActivityStarted(activity: Activity) {
                    startedActivities += 1
                    foreground = true
                }

                override fun onActivityStopped(activity: Activity) {
                    startedActivities = (startedActivities - 1).coerceAtLeast(0)
                    if (startedActivities != 0) return
                    foreground = false
                    // What the WebView last reported is not on screen any more.
                    // A backgrounded app must never suppress its own wake, and
                    // the report the WebView owes on resume is what restores it.
                    PushPresence.setVisible(emptyList())
                }

                override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
                override fun onActivityResumed(activity: Activity) {}
                override fun onActivityPaused(activity: Activity) {}
                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
                override fun onActivityDestroyed(activity: Activity) {}
            },
        )
    }

    companion object {
        /** True while at least one activity is started; false when backgrounded. */
        @Volatile
        var foreground: Boolean = false
            private set

        @Volatile
        var mapLibreInitialized: Boolean = false
            private set
    }
}
