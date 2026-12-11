package com.norfold.app;

/**
 * Distribution hook for updates.
 *
 * A Play-distributed build may not modify or replace itself (Play policy
 * 9888379), so this flavour registers no self-update plugin and the direct
 * flavour's whole com.norfold.app.update package is not compiled into it.
 * Play owns the bytes instead: [PlayUpdateGate] hands the reader to Google
 * Play's own update flow, which installs the new build and restarts the app.
 */
public final class UpdateRegistrar {
    private UpdateRegistrar() {}

    /** Called from MainActivity.onCreate, before the activity is STARTED. */
    public static void register(MainActivity activity) {
        PlayUpdateGate.install(activity);
    }

    /** Called from MainActivity.onResume, where Play may resume a flow. */
    public static void onResume(MainActivity activity) {
        PlayUpdateGate.resume(activity);
    }

    /**
     * Called from MainActivity.onDestroy. The result launcher belongs to the
     * activity's registry and dies with it, so the gate must not keep it.
     */
    public static void release(MainActivity activity) {
        PlayUpdateGate.release();
    }
}
