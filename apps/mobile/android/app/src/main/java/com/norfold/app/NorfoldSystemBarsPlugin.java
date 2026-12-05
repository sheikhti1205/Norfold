package com.norfold.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.os.Build;
import android.view.DisplayCutout;
import android.view.View;
import android.view.WindowInsets;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Immersive-mode preference: hides or keeps the Android system bars, and stores
 * the resolved bar-icon appearance.
 *
 * The preference is the native source of truth at boot (default on so existing
 * installs keep today's look). MainActivity owns every window and controller
 * change; this plugin only persists the choice and asks the host activity to
 * re-apply it immediately, so a change is visible without restarting the app.
 */
@CapacitorPlugin(name = "NorfoldSystemBars")
public class NorfoldSystemBarsPlugin extends Plugin {
    /** Read the stored choice; absence or a corrupt entry keeps the bars hidden. */
    static boolean readImmersive(Context context) {
        try {
            SharedPreferences prefs = prefs(context);
            Boolean stored = null;
            if (prefs.contains(ImmersiveModePreference.KEY_IMMERSIVE)) {
                stored = prefs.getBoolean(
                        ImmersiveModePreference.KEY_IMMERSIVE, ImmersiveModePreference.DEFAULT_IMMERSIVE);
            }
            return ImmersiveModePreference.resolveStored(stored);
        } catch (RuntimeException corrupt) {
            return ImmersiveModePreference.DEFAULT_IMMERSIVE;
        }
    }

    /**
     * Read the resolved bar-icon appearance. JS has not run before the first
     * frame, so an absent value falls back to the system night mode.
     */
    static boolean readDarkBackground(Context context) {
        boolean night = isNightMode(context);
        try {
            SharedPreferences prefs = prefs(context);
            Boolean stored = null;
            if (prefs.contains(ImmersiveModePreference.KEY_DARK_BACKGROUND)) {
                stored = prefs.getBoolean(ImmersiveModePreference.KEY_DARK_BACKGROUND, false);
            }
            return ImmersiveModePreference.resolveDarkBackground(stored, night);
        } catch (RuntimeException corrupt) {
            return night;
        }
    }

    private static boolean isNightMode(Context context) {
        return (context.getResources().getConfiguration().uiMode
                & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(ImmersiveModePreference.PREFS_NAME, Context.MODE_PRIVATE);
    }

    @PluginMethod public void isImmersive(PluginCall call) {
        call.resolve(result(readImmersive(getContext())));
    }

    @PluginMethod public void getDisplayCutout(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve(new JSObject());
            return;
        }
        activity.runOnUiThread(() -> {
            JSObject result = new JSObject();
            if (Build.VERSION.SDK_INT >= 28) {
                WindowInsets insets = activity.getWindow().getDecorView().getRootWindowInsets();
                View webView = activity.findViewById(R.id.webview);
                if (insets != null && webView != null && webView.isLaidOut()) {
                    DisplayCutout cutout = insets.getDisplayCutout();
                    int[] position = new int[2];
                    webView.getLocationInWindow(position);
                    int top = cutout == null ? 0 : Math.max(0, cutout.getSafeInsetTop() - position[1]);
                    result.put("top", top / (double) webView.getResources().getDisplayMetrics().density);
                }
            }
            call.resolve(result);
        });
    }

    @PluginMethod public void setImmersive(PluginCall call) {
        Boolean requested = call.getBoolean("enabled");
        if (!ImmersiveModePreference.shouldWrite(requested)) {
            // A missing flag is refused and reported, never treated as "off"
            // and never thrown into the caller.
            call.resolve(result(readImmersive(getContext())));
            return;
        }
        boolean enabled = Boolean.TRUE.equals(requested);
        prefs(getContext()).edit()
                .putBoolean(ImmersiveModePreference.KEY_IMMERSIVE, enabled)
                .apply();
        reapplyOnHost();
        call.resolve(result(enabled));
    }

    @PluginMethod public void setBarAppearance(PluginCall call) {
        Boolean requested = call.getBoolean("darkBackground");
        if (!ImmersiveModePreference.shouldWrite(requested)) {
            // Missing or malformed: report the current value, change nothing.
            call.resolve(appearanceResult(readDarkBackground(getContext())));
            return;
        }
        boolean darkBackground = Boolean.TRUE.equals(requested);
        prefs(getContext()).edit()
                .putBoolean(ImmersiveModePreference.KEY_DARK_BACKGROUND, darkBackground)
                .apply();
        reapplyOnHost();
        call.resolve(appearanceResult(darkBackground));
    }

    private void reapplyOnHost() {
        Activity activity = getActivity();
        if (activity instanceof MainActivity) ((MainActivity) activity).reapplySystemBars();
    }

    private static JSObject result(boolean enabled) {
        JSObject result = new JSObject();
        result.put("enabled", enabled);
        return result;
    }

    private static JSObject appearanceResult(boolean darkBackground) {
        JSObject result = new JSObject();
        result.put("darkBackground", darkBackground);
        return result;
    }
}
