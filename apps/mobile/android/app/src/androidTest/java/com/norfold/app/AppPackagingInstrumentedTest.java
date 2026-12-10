package com.norfold.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Instrumented packaging smoke test (NF-FRESH-017).
 *
 * <p>Runs on the managed emulator in CI. It proves the artifact that installs is
 * this app, not a template or a renamed copy: the target context carries this
 * application id, and the package manager resolves the launcher intent to
 * MainActivity. A copied id or a manifest that lost its launcher activity fails
 * here instead of at first launch on a device.
 *
 * <p>It deliberately does not touch the WebView, the network or the Supabase
 * configuration, so a headless emulator cannot make it flaky.
 */
@RunWith(AndroidJUnit4.class)
public class AppPackagingInstrumentedTest {

    private static Context targetContext() {
        return InstrumentationRegistry.getInstrumentation().getTargetContext();
    }

    @Test
    public void targetContextIsThisApplication() {
        assertEquals("com.norfold.app", targetContext().getPackageName());
    }

    @Test
    public void launcherIntentResolvesToMainActivity() {
        Context appContext = targetContext();
        Intent launch = appContext.getPackageManager()
                .getLaunchIntentForPackage(appContext.getPackageName());
        assertNotNull("the package declares no launcher intent", launch);
        assertEquals(new ComponentName(appContext, MainActivity.class), launch.getComponent());
    }
}
