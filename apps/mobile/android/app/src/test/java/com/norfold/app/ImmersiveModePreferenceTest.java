package com.norfold.app;

import static org.junit.Assert.*;

import org.junit.Test;

public class ImmersiveModePreferenceTest {
    @Test public void neverStoredDefaultsToImmersive() {
        assertTrue(ImmersiveModePreference.resolveStored(null));
    }
    @Test public void explicitStoredValuesWin() {
        assertTrue(ImmersiveModePreference.resolveStored(true));
        assertFalse(ImmersiveModePreference.resolveStored(false));
    }
    @Test public void missingArgumentIsRefusedInsteadOfThrown() {
        assertFalse(ImmersiveModePreference.shouldWrite(null));
        assertTrue(ImmersiveModePreference.shouldWrite(true));
        assertTrue(ImmersiveModePreference.shouldWrite(false));
    }
    @Test public void absentBackgroundFollowsSystemNightMode() {
        // Before JS has pushed the resolved app theme, uiMode is the only signal.
        assertTrue(ImmersiveModePreference.resolveDarkBackground(null, true));
        assertFalse(ImmersiveModePreference.resolveDarkBackground(null, false));
    }
    @Test public void storedBackgroundBeatsNightMode() {
        // The app's own resolution wins in both directions.
        assertTrue(ImmersiveModePreference.resolveDarkBackground(true, false));
        assertFalse(ImmersiveModePreference.resolveDarkBackground(false, true));
    }
}