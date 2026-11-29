#![cfg(target_os = "android")]

mod agent;
mod document_workspace;
mod lease;
mod lua_runner;

use serde_json::Value;
use std::sync::OnceLock;
use tauri::{
    Manager, Runtime, State,
    plugin::{Builder, PluginHandle, TauriPlugin},
};

#[tauri::command]
async fn provider<R: Runtime>(
    request: Value,
    webview: tauri::Webview<R>,
    handle: State<'_, PluginHandle<R>>,
    leases: State<'_, lease::Leases>,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Provider chat is available from the main window.".into());
    }
    let operation = request["operation"].as_str().unwrap_or_default();
    if matches!(operation, "journal" | "history") {
        return handle
            .run_mobile_plugin_async(
                if operation == "journal" {
                    "runJournal"
                } else {
                    "chatHistory"
                },
                request,
            )
            .await
            .map_err(|e| e.to_string());
    }
    if matches!(
        operation,
        "fill" | "submit" | "poll" | "verify" | "stop" | "stop_status"
    ) {
        let permit = leases.admit(
            agent::key(&request)?,
            matches!(operation, "stop" | "stop_status"),
            request["deadline"].as_u64().unwrap_or_default(),
        )?;
        let handle = handle.inner().clone();
        // Keep the permit with the native evaluation even if the frontend response disappears.
        return tauri::async_runtime::spawn(async move {
            let _permit = permit;
            handle
                .run_mobile_plugin_async("provider", request)
                .await
                .map_err(|_| "The Android provider browser is unavailable.".to_owned())
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    handle
        .run_mobile_plugin_async("provider", request)
        .await
        .map_err(|_| "The Android provider browser is unavailable.".to_owned())
}

// Android can recreate an Activity while a process-wide SAF worker still owns admitted work.
static PROCESS_LEASES: OnceLock<lease::Leases> = OnceLock::new();

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("android-provider")
        .setup(|app, api| {
            app.manage(PROCESS_LEASES.get_or_init(lease::Leases::default).clone());
            app.manage(api.register_android_plugin("com.green.magnum.provider", "ProviderPlugin")?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![provider, agent::android_agent])
        .build()
}
