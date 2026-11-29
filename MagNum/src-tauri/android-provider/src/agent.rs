use magnum_core::{
    Action,
    workspace_agent::{self, FILE_TOOLS, WINDOW_MAX_BYTES, WindowRequest, WorkspaceAccess},
};
use serde_json::{Value, json};
use tauri::{Runtime, State, ipc::Channel, plugin::PluginHandle};

use std::sync::{Arc, atomic::Ordering};

use crate::{
    document_workspace::DocumentWorkspace,
    lease::{Key, Leases, now},
    lua_runner,
};

pub fn key(params: &Value) -> Result<Key, String> {
    let id = |name: &str| {
        params[name]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 64)
            .map(str::to_owned)
            .ok_or_else(|| format!("Android run requires {name}."))
    };
    Ok(Key {
        owner: id("ownerId")?,
        run: id("runId")?,
    })
}

pub fn status(leases: &Leases) -> Value {
    match leases.status() {
        Some((key, phase)) => json!({ "runId": key.run, "ownerId": key.owner, "phase": phase }),
        None => json!({ "phase": "released" }),
    }
}

#[tauri::command]
pub async fn android_agent<R: Runtime>(
    request: Action,
    output: Channel<Value>,
    webview: tauri::Webview<R>,
    mobile: State<'_, PluginHandle<R>>,
    state: State<'_, Leases>,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Android agent tools are available from the main window.".into());
    }
    let field = |key: &str| request.params[key].as_str().unwrap_or("");
    let workspace = || DocumentWorkspace {
        uri: field("path").to_owned(),
        mobile: mobile.inner().clone(),
        guard: None,
        ui_deadline: request.params["deadline"].as_u64(),
    };
    match request.action.as_str() {
        "capabilities" => Ok(json!({
            "tools": FILE_TOOLS.iter().chain([&lua_runner::COMMAND_TOOL]).collect::<Vec<_>>(),
        })),
        "pick_folder" => mobile
            .run_mobile_plugin_async("pickWorkspace", json!({}))
            .await
            .map_err(|e| e.to_string()),
        "inspect" => {
            let workspace = workspace();
            let flags = request.params["flags"]
                .as_i64()
                .and_then(|flags| i32::try_from(flags).ok());
            tauri::async_runtime::spawn_blocking(move || workspace.inspect(flags))
                .await
                .map_err(|e| e.to_string())?
        }
        "preview" => {
            let workspace = workspace();
            let file = field("file");
            if workspace.uri.is_empty() || file.is_empty() {
                return Err("Choose a file in the selected Android workspace.".into());
            }
            let coordinate = |key: &str| {
                request.params[key]
                    .as_u64()
                    .and_then(|value| u32::try_from(value).ok())
                    .ok_or_else(|| format!("Invalid preview coordinate: {key}."))
            };
            let window = WindowRequest::new(
                coordinate("startLine")?,
                coordinate("endLine")?,
                coordinate("startColumn")?,
                WINDOW_MAX_BYTES,
            )?;
            let file = file.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                serde_json::to_value(workspace.read_window(&file, window)?)
                    .map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())?
        }
        "status" => Ok(status(&state)),
        "begin" => {
            let deadline = request.params["deadline"].as_u64().unwrap_or_default();
            let workspace = workspace();
            let mut permit = state.begin(key(&request.params)?, workspace.uri.clone(), deadline)?;
            tauri::async_runtime::spawn(async move {
                if !workspace.uri.is_empty() {
                    let _: Value = workspace.mobile.run_mobile_plugin_async(
                        "workspaceDocument",
                        json!({ "operation": "check", "uri": workspace.uri, "deadline": deadline }),
                    ).await.map_err(|e| e.to_string())?;
                }
                permit.finish_begin(deadline)?;
                Ok(json!({ "phase": "active" }))
            })
            .await
            .map_err(|e| e.to_string())?
        }
        "stop" | "end" => {
            let id = key(&request.params)?;
            state.stop(&id, request.action == "end");
            Ok(status(&state))
        }
        "tool" => {
            let deadline = request.params["deadline"].as_u64().unwrap_or_default();
            let id = key(&request.params)?;
            let permit = state.admit(id.clone(), false, deadline)?;
            let action: Action = serde_json::from_value(request.params["tool"].clone())
                .map_err(|e| e.to_string())?;
            let mut binding = request.params["binding"].clone();
            if key(&binding)? != id {
                return Err("The Android workspace tool has the wrong provider owner.".into());
            }
            binding["operation"] = json!("verify");
            binding["deadline"] = json!(deadline);
            let verified: Value = mobile
                .run_mobile_plugin_async("provider", binding)
                .await
                .map_err(|e| e.to_string())?;
            if verified["state"] != "verified" {
                return Ok(
                    json!({ "effect": "unsubmitted", "success": false, "error": "The original DeepSeek turn is no longer available." }),
                );
            }
            let guard = crate::document_workspace::DispatchGuard {
                cancelled: permit.cancelled.clone(),
                deadline,
                unknown: Arc::default(),
            };
            let workspace = DocumentWorkspace {
                uri: permit.workspace.clone(),
                mobile: mobile.inner().clone(),
                guard: Some(guard.clone()),
                ui_deadline: None,
            };
            if workspace.uri.is_empty() {
                return Err("This Android run has no workspace.".into());
            }
            tauri::async_runtime::spawn_blocking(move || {
                let _permit = permit;
                if guard.cancelled.load(Ordering::Acquire) || now() >= deadline {
                    return Ok(json!({ "effect": "unsubmitted", "success": false, "error": "Android tool dispatch stopped or expired." }));
                }
                let result = if action.action == lua_runner::COMMAND_TOOL.action {
                    let command = action.params["command"].as_str().ok_or("command must be a string.")?;
                    Ok(lua_runner::run(Arc::new(workspace), command, guard.cancelled, output))
                } else {
                    workspace_agent::dispatch(&workspace, action)
                };
                if guard.unknown.load(Ordering::Acquire) {
                    return Ok(json!({ "effect": "unknown", "success": false, "error": "Android could not confirm a document write. Inspect the original workspace before retrying." }));
                }
                let mut result = result.unwrap_or_else(|error| json!({ "success": false, "error": error }));
                result["effect"] = json!("observed");
                Ok(result)
            }).await.map_err(|e| e.to_string())?
        }
        _ => Err("Unknown Android agent operation.".into()),
    }
}
