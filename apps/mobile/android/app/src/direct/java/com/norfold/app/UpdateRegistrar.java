package com.norfold.app;

/**
 * Distribution hook for the self-updater.
 *
 * The direct build installs its own updates, so it registers the update
 * plugin. The Play build hands the reader to Google Play's update flow instead
 * (src/play/PlayUpdateGate.kt) and this engine is not compiled into it at all
 * (Play policy 9888379 / 16558241). Resolved at compile time by the flavour
 * source set, never at runtime.
 */
public final class UpdateRegistrar {
    private UpdateRegistrar() {}

    public static void register(MainActivity activity) {
        activity.registerPlugin(com.norfold.app.update.AppUpdatePlugin.class);
    }

    /**
     * The Play build asks Google Play for an update in its counterpart. The
     * direct build already offers updates through its own engine and the
     * Updates screen, so nothing runs on resume here.
     */
    public static void onResume(MainActivity activity) {
        // Intentionally empty.
    }

    /** The Play build drops its Play launcher here; this flavour holds none. */
    public static void release(MainActivity activity) {
        // Intentionally empty.
    }
}
