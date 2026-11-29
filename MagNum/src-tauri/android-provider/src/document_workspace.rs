use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use magnum_core::workspace_agent::{TextWindow, WindowRequest, WorkspaceAccess};
use magnum_fs::text_window::bounded_path;
use magnum_fs::{exact_patch, workspace::FileNode};
use serde_json::{Value, json};
use tauri::{Runtime, plugin::PluginHandle};

#[derive(Clone)]
pub struct DispatchGuard {
    pub cancelled: Arc<AtomicBool>,
    pub deadline: u64,
    pub unknown: Arc<AtomicBool>,
}

pub struct DocumentWorkspace<R: Runtime> {
    pub uri: String,
    pub mobile: PluginHandle<R>,
    pub guard: Option<DispatchGuard>,
    pub ui_deadline: Option<u64>,
}

impl<R: Runtime> DocumentWorkspace<R> {
    pub fn inspect(&self, flags: Option<i32>) -> Result<Value, String> {
        let mut args = json!({ "depth": 10, "limit": 800 });
        if let Some(flags) = flags {
            args["selectionFlags"] = flags.into();
        }
        let result = self.call("list", ".", args)?;
        Ok(json!({
            "tree": result["entries"],
            "name": result["name"],
            "truncated": result["truncated"] == true,
        }))
    }

    fn call(&self, operation: &str, path: &str, mut args: Value) -> Result<Value, String> {
        if let Some(guard) = &self.guard {
            if guard.cancelled.load(Ordering::Acquire) || crate::lease::now() >= guard.deadline {
                return Err("The Android workspace operation stopped or expired.".into());
            }
            args["deadline"] = guard.deadline.into();
        } else {
            args["uiRequest"] = true.into();
            if let Some(deadline) = self.ui_deadline {
                args["deadline"] = deadline.into();
            }
        }
        args["operation"] = operation.into();
        args["uri"] = self.uri.as_str().into();
        args["path"] = path.into();
        let value = self
            .mobile
            .run_mobile_plugin("workspaceDocument", args)
            .map_err(|error| error.to_string());
        if matches!(operation, "create" | "replace") && value.is_err() {
            if let Some(guard) = &self.guard {
                guard.unknown.store(true, Ordering::Release);
            }
        }
        let value: Value = value?;
        if value["notStarted"] == true {
            return Err("The queued Android workspace operation expired before starting.".into());
        }
        Ok(value)
    }
}

impl<R: Runtime> WorkspaceAccess for DocumentWorkspace<R> {
    fn read(&self, path: &str) -> Result<String, String> {
        let result = self.call("read", path, json!({}))?;
        result["content"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| "Android did not return the file content.".into())
    }

    fn read_window(&self, path: &str, request: WindowRequest) -> Result<TextWindow, String> {
        bounded_path(path)?;
        let args = serde_json::to_value(request).map_err(|error| error.to_string())?;
        let result = self.call("readWindow", path, args)?;
        serde_json::from_value(result).map_err(|error| error.to_string())
    }

    fn search(&self, query: &str, path: &str) -> Result<Value, String> {
        bounded_path(path)?;
        self.call("search", path, json!({ "query": query }))
    }

    fn list(
        &self,
        path: &str,
        depth: usize,
        limit: usize,
    ) -> Result<(Vec<FileNode>, bool), String> {
        let mut result = self.call("list", path, json!({ "depth": depth, "limit": limit }))?;
        let entries =
            serde_json::from_value(result["entries"].take()).map_err(|error| error.to_string())?;
        Ok((entries, result["truncated"] == true))
    }

    fn create(&self, path: &str, content: &str) -> Result<Value, String> {
        self.call("create", path, json!({ "content": content }))?;
        Ok(json!({ "success": true, "message": format!("Created {path}") }))
    }

    fn patch(&self, patches: &[Value]) -> Result<Value, String> {
        let mut seen = HashSet::new();
        let mut details = Vec::new();
        for patch in patches {
            if self
                .guard
                .as_ref()
                .is_some_and(|guard| guard.unknown.load(Ordering::Acquire))
            {
                break;
            }
            // The dispatcher validates the fields before calling this method.
            let file = patch["file"].as_str().unwrap();
            let search = patch["search"].as_str().unwrap();
            let replace = patch["replace"].as_str().unwrap();
            if !seen.insert((file, search, replace)) {
                continue;
            }
            let result = (|| {
                let before = self.read(file)?;
                let (mut after, search, replace) = exact_patch(&before, search, replace)?;
                if before.contains("\r\n") {
                    after = after.replace('\n', "\r\n");
                }
                let edit = if before == after {
                    Value::Null
                } else {
                    self.call(
                        "replace",
                        file,
                        json!({ "expected": before, "content": after }),
                    )?;
                    json!({ "search": search, "replace": replace })
                };
                Ok::<_, String>(edit)
            })();
            details.push(match result {
                Ok(edit) => json!({ "file": file, "success": true, "message": format!("Patched {file}"), "edit": edit }),
                Err(error) => json!({ "file": file, "success": false, "message": error }),
            });
        }
        Ok(
            json!({ "success": details.iter().all(|detail| detail["success"] == true), "details": details }),
        )
    }
}
