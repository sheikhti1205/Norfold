package com.norfold.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Build-time distribution facts, surfaced to the web layer.
 *
 * SELF_UPDATE_ENABLED is a Gradle buildConfigField: the direct build downloads
 * and installs its own updates, the Play build must not (Play policy 9888379 /
 * 16558241). The value is baked into the native build, so JS reads a constant
 * instead of guessing from plugin availability. Registered in every flavour,
 * because the Play build is the one that must report `false`.
 */
@CapacitorPlugin(name = "NorfoldDistribution")
class DistributionPlugin : Plugin() {
    @PluginMethod
    fun getDistribution(call: PluginCall) {
        call.resolve(JSObject()
            .put("distribution", BuildConfig.DISTRIBUTION)
            .put("selfUpdateEnabled", BuildConfig.SELF_UPDATE_ENABLED))
    }
}
