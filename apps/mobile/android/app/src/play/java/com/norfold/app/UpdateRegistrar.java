package com.norfold.app;

/**
 * Distribution hook for the self-updater.
 *
 * A Play-distributed build may not modify or replace itself (Play policy
 * 9888379), so this flavour registers no update plugin. There is no engine
 * class in src/play to reach: the whole com.norfold.app.update package is
 * compiled only for the direct flavour.
 */
public final class UpdateRegistrar {
    private UpdateRegistrar() {}

    public static void register(MainActivity activity) {
        // Intentionally empty: Google Play installs this build's updates.
    }
}
