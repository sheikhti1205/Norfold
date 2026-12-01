package com.norfold.app;

/**
 * Distribution hook for the self-updater.
 *
 * The direct build installs its own updates, so it registers the update
 * plugin. The Play build has a no-op counterpart in src/play and the update
 * engine is not compiled into it at all (Play policy 9888379 / 16558241).
 * Resolved at compile time by the flavour source set, never at runtime.
 */
public final class UpdateRegistrar {
    private UpdateRegistrar() {}

    public static void register(MainActivity activity) {
        activity.registerPlugin(com.norfold.app.update.AppUpdatePlugin.class);
    }
}
