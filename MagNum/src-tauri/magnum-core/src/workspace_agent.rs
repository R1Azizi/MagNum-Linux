use magnum_fs::text_window::bounded_path;
pub use magnum_fs::text_window::{
    TextWindow, WindowRequest, WindowStop, WINDOW_MAX_BYTES, WINDOW_MAX_LINES, WINDOW_SCAN_BYTES,
};
use magnum_fs::workspace::{search_files, FileNode, Workspace};
use serde::Serialize;
use serde_json::{json, Value};
use std::fmt::Write;

use crate::Action;

pub trait WorkspaceAccess: Send + Sync {
    /// Whole-file reads for edit preconditions and Lua. These retain the 256 KiB limit.
    fn read(&self, path: &str) -> Result<String, String>;
    fn read_window(&self, path: &str, request: WindowRequest) -> Result<TextWindow, String>;
    fn list(&self, path: &str, depth: usize, limit: usize)
        -> Result<(Vec<FileNode>, bool), String>;
    fn create(&self, path: &str, content: &str) -> Result<Value, String>;
    fn patch(&self, patches: &[Value]) -> Result<Value, String>;

    fn search(&self, query: &str, path: &str) -> Result<Value, String> {
        let (tree, limited) = self.list(path, 16, 1200)?;
        Ok(search_files(tree, limited, query, |path| self.read(path)))
    }
}

impl WorkspaceAccess for Workspace {
    fn read(&self, path: &str) -> Result<String, String> {
        Workspace::read(self, path)
    }

    fn read_window(&self, path: &str, request: WindowRequest) -> Result<TextWindow, String> {
        Workspace::read_window(self, path, request)
    }

    fn list(
        &self,
        path: &str,
        depth: usize,
        limit: usize,
    ) -> Result<(Vec<FileNode>, bool), String> {
        Workspace::list(self, path, depth, limit)
    }

    fn create(&self, path: &str, content: &str) -> Result<Value, String> {
        if self.resolve(path)?.exists() {
            return Err("The destination already exists. Use patch_file to edit it.".into());
        }
        self.mutate(json!({ "op": "create_file", "file": path, "content": content }))
    }

    fn patch(&self, patches: &[Value]) -> Result<Value, String> {
        self.mutate(json!({ "op": "patch_batch", "patches": patches }))
    }
}

#[derive(Serialize)]
pub struct Tool {
    pub action: &'static str,
    pub description: &'static str,
    pub args: &'static str,
}

pub const FILE_TOOLS: &[Tool] = &[
    Tool { action: "list_dir", description: "List entries and their workspace-relative paths. Depth is optional (1–5).", args: r#"{"path":".","depth":2}"# },
    Tool { action: "search_code", description: "Search UTF-8 source for a literal string. Path is optional. Inspect truncated and coverage for incomplete Android results.", args: r#"{"query":"function add","path":"."}"# },
    Tool { action: "read_files", description: "Read up to five UTF-8 files. Each entry is a path or a read_file argument object.", args: r#"{"files":["src/math.lua"]}"# },
    Tool { action: "read_file", description: "Read an inclusive, 1-based line range. For outputLimit, pass nextLine and nextColumn as start_line and start_column with the same end_line. A range stop allows requesting later lines. A scanLimit stop marks the readable prefix limit.", args: r#"{"file":"src/math.lua","start_line":1,"end_line":100}"# },
    Tool { action: "create_file", description: "Create a new text file and any missing parents.", args: r#"{"file":"tests/test.lua","content":"assert(1 + 1 == 2)"}"# },
    Tool { action: "patch_file", description: "Replace exact existing text. Use an unnumbered, unique search snippet from a read. Use an empty replace string to remove text.", args: r#"{"patches":[{"file":"src/math.lua","search":"a - b","replace":"a + b"}]}"# },
];

fn required<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params[key]
        .as_str()
        .ok_or_else(|| format!("{key} must be a string."))
}

fn number(params: &Value, key: &str, default: u32) -> Result<u32, String> {
    match params.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(|| {
                format!("{key} must be a nonnegative integer within the read window limit.")
            }),
    }
}

fn window_request(params: &Value, budget: u32) -> Result<WindowRequest, String> {
    let from = number(params, "start_line", 1)?;
    let to = number(params, "end_line", 500_u32.max(from))?;
    let column = number(params, "start_column", 0)?;
    WindowRequest::new(from, to, column, budget)
}

fn bounded_error(mut error: String) -> String {
    if error.len() > 512 {
        let mut end = 512;
        while !error.is_char_boundary(end) {
            end -= 1;
        }
        error.truncate(end);
    }
    error
}

fn read(
    workspace: &dyn WorkspaceAccess,
    file: &str,
    request: WindowRequest,
) -> Result<Value, String> {
    bounded_path(file)?;
    let window = workspace
        .read_window(file, request)
        .map_err(bounded_error)?;
    let mut content = String::new();
    for (index, line) in window.text.split_terminator('\n').enumerate() {
        if index != 0 {
            content.push('\n');
        }
        write!(content, "{}: {line}", request.start_line() as usize + index)
            .expect("writing into a String");
    }
    let mut result = json!({
        "file": file,
        "content": content,
        "stop": window.stop,
        "nextLine": window.next_line,
        "nextColumn": window.next_column,
        "scannedBytes": window.scanned_bytes,
    });
    if window.next_column.is_some_and(|column| column != 0) {
        result["truncatedLine"] = json!(window.next_line);
    }
    Ok(result)
}

fn batch_read(workspace: &dyn WorkspaceAccess, entry: &Value) -> Value {
    let file = entry.as_str().or_else(|| entry["file"].as_str());
    let result = (|| {
        let file = file.ok_or("Each entry must be a path or a read_file argument object.")?;
        read(workspace, file, window_request(entry, 2_000)?)
    })();
    result.unwrap_or_else(
        |error| json!({ "file": file.filter(|file| bounded_path(file).is_ok()), "error": error }),
    )
}

pub fn dispatch(workspace: &dyn WorkspaceAccess, action: Action) -> Result<Value, String> {
    let p = &action.params;
    match action.action.as_str() {
        "list_dir" => {
            let path = p["path"].as_str().unwrap_or(".");
            let depth = p["depth"].as_u64().unwrap_or(2).clamp(1, 5) as usize;
            let (entries, truncated) = workspace.list(path, depth, 120)?;
            Ok(json!({ "entries": entries, "truncated": truncated }))
        }
        "search_code" => {
            let query = required(p, "query")?;
            if query.is_empty() || query.len() > 1024 {
                return Err("Search queries must contain 1–1024 bytes.".into());
            }
            workspace.search(query, p["path"].as_str().unwrap_or("."))
        }
        "read_file" => read(
            workspace,
            required(p, "file")?,
            window_request(p, WINDOW_MAX_BYTES)?,
        ),
        "read_files" => {
            let files = p["files"]
                .as_array()
                .filter(|files| (1..=5).contains(&files.len()))
                .ok_or("files must contain one to five paths or read_file argument objects.")?;
            let results: Vec<_> = files
                .iter()
                .map(|file| batch_read(workspace, file))
                .collect();
            Ok(json!({ "files": results }))
        }
        "create_file" => {
            let path = required(p, "file")?;
            let content = required(p, "content")?;
            if content.len() > 64 * 1024 || content.contains('\0') {
                return Err("New files must be text and at most 64 KiB.".into());
            }
            workspace.create(path, content)
        }
        "patch_file" => {
            let patches = p["patches"]
                .as_array()
                .filter(|patches| (1..=12).contains(&patches.len()))
                .ok_or("patches must contain one to twelve edits.")?;
            for patch in patches {
                let file = required(patch, "file")?;
                let search = required(patch, "search")?;
                let replace = required(patch, "replace")?;
                if search.trim().is_empty()
                    || search.len() + replace.len() > 32 * 1024
                    || replace.contains('\0')
                {
                    return Err(
                        "Each patch needs a nonempty search and at most 32 KiB of text.".into(),
                    );
                }
                workspace.read(file)?;
            }
            workspace.patch(patches)
        }
        other => Err(format!("Unsupported Android workspace tool: {other}")),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::symlink,
        time::{SystemTime, UNIX_EPOCH},
    };

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "magnum-windows-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn write(&self, name: &str, content: impl AsRef<[u8]>) {
            fs::write(self.0.join(name), content).unwrap();
        }

        fn run(&self, action: &str, params: Value) -> Result<Value, String> {
            dispatch(
                &Workspace::open(&self.0).unwrap(),
                Action {
                    action: action.into(),
                    params,
                },
            )
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn windows_cross_whole_file_limit_without_widening_edits() {
        let fixture = Fixture::new();
        let workspace = Workspace::open(&fixture.0).unwrap();
        for size in [256 * 1024 - 1, 256 * 1024, 256 * 1024 + 1] {
            fixture.write("boundary", format!("head\n{}", "x".repeat(size - 5)));
            let response = fixture
                .run("read_file", json!({"file": "boundary", "end_line": 1}))
                .unwrap();
            assert_eq!(response["content"], "1: head");
            assert_eq!(response["stop"], "range");
            assert_eq!(response["nextLine"], 2);
            assert_eq!(workspace.read("boundary").is_ok(), size <= 256 * 1024);
        }
        assert!(fixture
            .run(
                "patch_file",
                json!({
                    "patches": [{"file": "boundary", "search": "head", "replace": "changed"}]
                })
            )
            .is_err());
        assert_eq!(
            fs::metadata(fixture.0.join("boundary")).unwrap().len(),
            256 * 1024 + 1
        );

        let middle = format!("{}\r\n", "x".repeat(1022)).repeat(3500);
        fixture.write("large", format!("first\r\n{middle}late𐐷\r\nlast"));
        let head = fixture
            .run("read_file", json!({"file":"large", "end_line": 1}))
            .unwrap();
        assert_eq!(head["content"], "1: first");
        assert!(head["scannedBytes"].as_u64().unwrap() <= 8192);
        let batch = fixture
            .run(
                "read_files",
                json!({"files": [
                    {"file":"large", "start_line":3502, "end_line":3503},
                    "missing",
                    "large"
                ]}),
            )
            .unwrap();
        assert_eq!(batch["files"][0]["content"], "3502: late𐐷\n3503: last");
        assert_eq!(batch["files"][0]["stop"], "eof");
        assert!(batch["files"][1]["error"].is_string());
        assert_eq!(batch["files"][2]["stop"], "outputLimit");
    }

    #[test]
    fn long_line_continuation_preserves_every_byte_and_bounds_json() {
        let fixture = Fixture::new();
        let line = "𐐷\u{1}/\\\"é".repeat(32_000);
        fixture.write("long", format!("{line}\r\nlast"));
        let mut column = 0;
        let mut rebuilt = String::new();
        let mut max_json = 0;
        loop {
            let result = fixture
                .run(
                    "read_file",
                    json!({
                        "file":"long", "start_line":1, "end_line":1, "start_column":column
                    }),
                )
                .unwrap();
            let piece = result["content"]
                .as_str()
                .unwrap()
                .strip_prefix("1: ")
                .unwrap();
            rebuilt.push_str(piece);
            let bytes = serde_json::to_vec(&result).unwrap().len();
            max_json = max_json.max(bytes);
            assert!(bytes <= 10_200);
            if result["stop"] == "range" {
                assert_eq!(result["nextLine"], 2);
                assert_eq!(result["nextColumn"], 0);
                break;
            }
            assert_eq!(result["stop"], "outputLimit");
            assert_eq!(result["truncatedLine"], 1);
            assert_eq!(result["nextLine"], 1);
            let next = result["nextColumn"].as_u64().unwrap();
            assert!(next > column);
            assert_eq!(next as usize, rebuilt.len());
            column = next;
        }
        assert_eq!(rebuilt, line);
        let batch = fixture
            .run(
                "read_files",
                json!({"files": ["long", "long", "long", "long", "long"]}),
            )
            .unwrap();
        let batch_size = serde_json::to_vec(&batch).unwrap().len();
        assert!(batch_size <= 11_000);
        println!("largest sampled single agent JSON: {max_json} bytes, batch: {batch_size} bytes");
    }

    #[test]
    fn reports_eof_scan_limit_and_invalid_coordinates() {
        let fixture = Fixture::new();
        fixture.write("small", "𐐷\n\nfour\n");
        fixture.write("empty", "");
        for (file, line) in [("small", 4), ("empty", 1)] {
            let result = fixture
                .run("read_file", json!({"file":file, "start_line":line}))
                .unwrap();
            assert_eq!(result["content"], "");
            assert_eq!(result["stop"], "eof");
            assert_eq!(result["nextLine"], Value::Null);
        }
        for invalid in [
            json!({"file":"small", "start_line":0}),
            json!({"file":"small", "start_line":-1}),
            json!({"file":"small", "end_line":null}),
            json!({"file":"small", "end_line":1.5}),
            json!({"file":"small", "start_line":9_000_000}),
            json!({"file":"small", "start_line":3, "end_line":1}),
            json!({"file":"small", "start_column":2}),
            json!({"file":"small", "start_column":5}),
            json!({"file":"small", "start_line":4, "start_column":1}),
        ] {
            assert!(fixture.run("read_file", invalid).is_err());
        }
        fixture.write("binary", b"\xff\ntext");
        assert!(fixture
            .run("read_file", json!({"file":"binary", "start_line":2}))
            .is_err());

        fixture.write("too-far", vec![b'x'; WINDOW_SCAN_BYTES as usize + 1]);
        let result = fixture
            .run("read_file", json!({"file":"too-far", "start_line":2}))
            .unwrap();
        assert_eq!(result["stop"], "scanLimit");
        assert_eq!(result["content"], "");
        assert_eq!(result["scannedBytes"], WINDOW_SCAN_BYTES);
        assert_eq!(result["nextLine"], Value::Null);

        fixture.write("many-lines", "\n".repeat(505));
        let result = fixture
            .run("read_file", json!({"file":"many-lines", "end_line":505}))
            .unwrap();
        assert_eq!(result["stop"], "outputLimit");
        assert_eq!(result["nextLine"], 501);
        assert_eq!(result["nextColumn"], 0);
        assert_eq!(result["content"].as_str().unwrap().lines().count(), 500);
    }

    #[test]
    fn workspace_tools_reject_outside_paths_and_write_only_unique_exact_patches() {
        let base = std::env::temp_dir().join(format!(
            "magnum-workspace-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let project = base.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(base.join("outside.lua"), "private content").unwrap();
        symlink(&base, project.join("outside")).unwrap();
        let run = |action: &str, params| {
            dispatch(
                &Workspace::open(&project).unwrap(),
                Action {
                    action: action.into(),
                    params,
                },
            )
        };
        assert!(run("read_file", json!({ "file": "../outside.lua" })).is_err());
        assert!(run("read_file", json!({ "file": "outside/outside.lua" })).is_err());
        assert!(run(
            "create_file",
            json!({ "file": "outside/new.lua", "content": "bad" })
        )
        .is_err());
        assert_eq!(
            run(
                "create_file",
                json!({ "file": "src/math.lua", "content": "old\nold\n" })
            )
            .unwrap()["success"],
            true
        );
        assert_eq!(run("patch_file", json!({ "patches": [{ "file": "src/math.lua", "search": "old", "replace": "new" }] })).unwrap()["success"], false);
        assert_eq!(
            fs::read_to_string(project.join("src/math.lua")).unwrap(),
            "old\nold\n"
        );
        assert_eq!(run("patch_file", json!({ "patches": [{ "file": "src/math.lua", "search": "old\nold", "replace": "new" }] })).unwrap()["success"], true);
        assert_eq!(
            fs::read_to_string(project.join("src/math.lua")).unwrap(),
            "new\n"
        );
        assert!(!base.join("new.lua").exists());
        fs::remove_dir_all(base).unwrap();
    }
}
