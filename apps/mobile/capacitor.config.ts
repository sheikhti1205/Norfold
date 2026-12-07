import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.norfold.app",
  appName: "Norfold",
  webDir: "dist",
  // Bridge logging is OFF in every packaged build.
  // `production` mirrored every WebView console line AND every plugin call
  // result/parameter into logcat, which exposed a Google OAuth access token,
  // SQL text and message bodies. Release diagnostics stay available through
  // the explicitly enabled DevTools attach point below and Sentry; they must
  // never be a world-readable log sink.
  loggingBehavior: "none",
  android: {
    // Off in every packaged build. Debug and signeddev re-enable it from
    // MainActivity when BuildConfig.DEBUG is true, so device diagnostics keep
    // their attach point while a consumer release is not inspectable.
    webContentsDebuggingEnabled: false,
  },
  server: {
    // Web assets live inside the APK; the app talks only to hosted Supabase (HTTPS).
    androidScheme: "https",
  },
  plugins: {
    ShortLinkResolver: {},
  },
};

export default config;
