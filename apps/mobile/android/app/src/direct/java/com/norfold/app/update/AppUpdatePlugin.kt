package com.norfold.app.update

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name="NorfoldAppUpdate")
class AppUpdatePlugin : Plugin() {
    private val engine get()=AppUpdateEngine.get(context)
    private var unsubscribe: (()->Unit)?=null
    override fun load() {unsubscribe=engine.observe{notifyListeners("updateState",it)}}
    override fun handleOnDestroy() {unsubscribe?.invoke();unsubscribe=null}
    @PluginMethod fun getIdentity(call: PluginCall)=safe(call) {
        val i=engine.identity()
        call.resolve(JSObject().put("packageName",i.packageName).put("versionCode",i.versionCode)
            .put("signingChannel",i.channel).put("abi",i.abi).put("sdk",i.sdk))
    }
    @PluginMethod fun getState(call: PluginCall) {engine.refresh({call.resolve(it)},{call.reject("Update unavailable",it)})}
    @PluginMethod fun startDownload(call: PluginCall)=safe(call) {
        val artifact=call.getObject("artifact") ?: throw UpdateRejected("metadata")
        call.resolve(engine.start(AppUpdateRequest.spec(artifact,call.getData()),activity))
    }
    @PluginMethod fun requestInstall(call: PluginCall)=safe(call) {engine.install(id(call),activity,{call.resolve(it)},{call.reject("Update unavailable",it)})}
    @PluginMethod fun openPermissionSettings(call: PluginCall)=safe(call) {call.resolve(engine.permission(id(call),activity))}
    @PluginMethod fun cancel(call: PluginCall)=safe(call) {call.resolve(engine.cancel(id(call)))}
    private fun id(call: PluginCall)=call.getString("releaseId")?.takeIf{AppUpdatePolicy.releaseId(it)} ?: throw UpdateRejected("metadata")
    private fun safe(call: PluginCall,block: ()->Unit) {
        try {block()} catch(e:Exception) {call.reject("Update unavailable",if(e is UpdateRejected)e.code else "unavailable")}
    }
}
