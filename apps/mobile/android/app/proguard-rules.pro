# Norfold — release keep rules.
#
# The release build runs R8 (minifyEnabled + shrinkResources) with
# `proguard-android-optimize.txt`. @capacitor/android 8.6.x ships consumer
# rules for the plugin registry, the plugin annotations and the callback
# methods it resolves reflectively, and AGP keeps @JavascriptInterface
# members. What is left is what neither of them can see: this app's own
# reflective and JNI seams.

# JNI boundary. needle_bridge.cpp links against
# Java_com_norfold_app_needle_NeedleBridge_native* by symbol name, so renaming
# the class or any of its native methods breaks the link at runtime, not at
# build time. The same file looks up NativeNeedleException by class name and
# its (String, String) constructor by signature.
-keep class com.norfold.app.needle.NeedleBridge { *; }
-keep class com.norfold.app.needle.NativeNeedleException { *; }

# WebView bridge members that JavaScript calls by name. AGP keeps these too;
# this stays explicit because the bridge object is installed at runtime and a
# stripped method fails silently in the page instead of failing the build.
-keepclassmembers class * {
  @android.webkit.JavascriptInterface <methods>;
}

# Capacitor registers the plugin class, but its @PluginMethod members are
# dispatched by name. Capacitor's consumer rules cover Plugin subclasses;
# keeping this one explicitly documents the contract for the embedding bridge
# that is also reached through JNI.
-keep public class com.norfold.app.vlm.EmbeddingPlugin {
  @com.getcapacitor.PluginMethod <methods>;
}
