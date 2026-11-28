use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use magnum_core::{
    Action,
    workspace_agent::{self, FILE_TOOLS, WorkspaceAccess},
};
use serde_json::{Value, json};
use tauri::{Runtime, State, ipc::Channel, plugin::PluginHandle};

use crate::{document_workspace::DocumentWorkspace, lua_runner};

#[derive(Clone)]
struct Run {
    id: String,
    workspace: Arc<dyn WorkspaceAccess>,
    cancelled: Arc<AtomicBool>,
    dispatch: Arc<Mutex<()>>,
}

#[derive(Default)]
pub struct AgentState(Mutex<Option<Run>>);

fn current(state: &AgentState, id: &str) -> Result<Run, String> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .filter(|run| run.id == id)
        .cloned()
        .ok_or_else(|| "The Android run has ended.".into())
}

#[tauri::command]
pub async fn android_agent<R: Runtime>(
    request: Action,
    output: Channel<Value>,
    webview: tauri::Webview<R>,
    mobile: State<'_, PluginHandle<R>>,
    state: State<'_, AgentState>,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Android agent tools are available from the main window.".into());
    }
    let field = |key: &str| request.params[key].as_str().unwrap_or("");
    let workspace = || DocumentWorkspace {
        uri: field("path").to_owned(),
        mobile: mobile.inner().clone(),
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
            let file = field("file").to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                if file.is_empty() {
                    workspace.inspect()
                } else {
                    Ok(json!({ "content": workspace.read(&file)? }))
                }
            })
            .await
            .map_err(|e| e.to_string())?
        }
        "begin" => {
            let id = field("runId");
            if id.is_empty() {
                return Err("A run ID is required.".into());
            }
            let workspace = workspace();
            let _: Value = mobile
                .run_mobile_plugin_async(
                    "workspaceDocument",
                    json!({ "operation": "check", "uri": workspace.uri }),
                )
                .await
                .map_err(|e| e.to_string())?;
            let mut slot = state.0.lock().map_err(|e| e.to_string())?;
            if slot.is_some() {
                return Err("An Android workspace run is already active.".into());
            }
            *slot = Some(Run {
                id: id.into(),
                workspace: Arc::new(workspace),
                cancelled: Arc::default(),
                dispatch: Arc::default(),
            });
            Ok(json!({}))
        }
        "stop" => {
            if let Ok(run) = current(&state, field("runId")) {
                run.cancelled.store(true, Ordering::Relaxed);
            }
            Ok(json!({}))
        }
        "end" => {
            let mut slot = state.0.lock().map_err(|e| e.to_string())?;
            if slot.as_ref().is_some_and(|run| run.id == field("runId")) {
                if let Some(run) = slot.take() {
                    run.cancelled.store(true, Ordering::Relaxed);
                }
            }
            Ok(json!({}))
        }
        "tool" => {
            let run = current(&state, field("runId"))?;
            let action: Action = serde_json::from_value(request.params["tool"].clone())
                .map_err(|e| e.to_string())?;
            tauri::async_runtime::spawn_blocking(move || {
                let _guard = run
                    .dispatch
                    .try_lock()
                    .map_err(|_| "An Android workspace tool is already running.")?;
                if run.cancelled.load(Ordering::Relaxed) {
                    return Err("The Android run was stopped.".into());
                }
                if action.action == lua_runner::COMMAND_TOOL.action {
                    let command = action.params["command"]
                        .as_str()
                        .ok_or("command must be a string.")?;
                    Ok(lua_runner::run(
                        run.workspace,
                        command,
                        run.cancelled,
                        output,
                    ))
                } else {
                    workspace_agent::dispatch(run.workspace.as_ref(), action)
                }
            })
            .await
            .map_err(|e| e.to_string())?
        }
        _ => Err("Unknown Android agent operation.".into()),
    }
}
