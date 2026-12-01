package com.norfold.app;

/**
 * Pure decisions for the immersive-mode preference, free of Android types so
 * the JVM unit tests can pin every branch. The plugin owns reading and writing
 * the dedicated preference file; this class only decides what an absent stored
 * value or a missing method argument means.
 */
public final class ImmersiveModePreference {
    /** Dedicated store: no other native preference shares this file. */
    public static final String PREFS_NAME = "norfold_system_bars";
    /** Stable key. Existing installs have no entry and must keep hiding the bars. */
    public static final String KEY_IMMERSIVE = "immersive";
    /** Stable key for the resolved system-bar icon appearance. */
    public static final String KEY_DARK_BACKGROUND = "darkBackground";
    /** The behaviour every existing install already has, so absent means on. */
    public static final boolean DEFAULT_IMMERSIVE = true;

    private ImmersiveModePreference() { }

    /** A stored boolean wins; only a never-written key falls back to the default. */
    public static boolean resolveStored(Boolean stored) {
        return stored == null ? DEFAULT_IMMERSIVE : stored;
    }

    /** A missing argument is refused as a no-op: only an explicit boolean may be written. */
    public static boolean shouldWrite(Boolean requested) {
        return requested != null;
    }

    /**
     * The app theme is the authority once JS has pushed it. Before that, the
     * system night mode is the only signal available, so an absent value uses it.
     */
    public static boolean resolveDarkBackground(Boolean stored, boolean nightMode) {
        return stored == null ? nightMode : stored;
    }
}
