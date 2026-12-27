//! 防丢保险：未保存内容草稿快照（崩溃 / 断电 / 强杀后的恢复来源）。
//!
//! 数据落盘在 `app_local_data_dir/drafts/<draftId>/`：
//! - `meta.json`  草稿元数据（归属实例、原路径、显示名、排版布局、基线哈希与时间）
//! - `content.md` 正文原样 UTF-8；不 JSON 转义，省开销也便于排查
//!
//! 设计边界（有意为之，勿扩）：
//! - **只写 solo 自己的数据目录，永不碰用户原文件**。删草稿只发生在用户明确保存成功或
//!   明确放弃时，由前端按本会话实际写过的 `id` 调用删除。
//! - `id` 由前端「每次打开/新建一篇文档」生成，**不由路径或窗口标签推导**——
//!   否则崩溃后重开同篇继续编辑会覆盖待救草稿，改名也会认错人。
//!   `id` 同时充当目录名，必须只含 ASCII 字母数字与 `-` `_`（防路径穿越）。
//! - 单份上限 16 MB；写入一律 tmp + rename 原子写；meta 后写（有 meta 视为草稿完整）。
//! - 读取时顺手清理：过期（超过 7 天）或损坏/缺正文的草稿直接删，总数超 20 份保留最新。
//!   清理失败不影响列出结果；所有 IO 走同一把互斥锁串行，避免同 id 并发写撞 tmp。

use crate::error::AppError;
use crate::models::DocumentLayout;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

const DRAFTS_DIR: &str = "drafts";
const META_FILE: &str = "meta.json";
const CONTENT_FILE: &str = "content.md";
/// 草稿保留天数
const DRAFT_RETENTION_DAYS: u64 = 7;
const DRAFT_RETENTION_MS: u64 = DRAFT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/// 草稿份数上限（超出保留最新）
const DRAFT_KEEP_MAX: usize = 20;
/// 单份草稿体积上限（字节）；前端有同名常量做提前跳过与提示，两边保持一致
const DRAFT_MAX_BYTES: usize = 16 * 1024 * 1024;
/// 全部草稿 IO 串行，避免同 id 并发写共用同一个 tmp 文件
static IO_LOCK: Mutex<()> = Mutex::new(());
/// 进程实例标识（pid + 本进程首次调用时刻）：**整个进程共享**。
/// 不能用前端每个窗口各自生成的 id —— 多窗口是多个 WebView 页面，会误把别的窗口
/// 正在编辑的活草稿当成「上次崩溃遗留」弹恢复条。放在 Rust 进程里取才唯一。
static PROCESS_INSTANCE_ID: OnceLock<String> = OnceLock::new();

fn process_instance_id() -> &'static str {
    PROCESS_INSTANCE_ID
        .get_or_init(|| format!("{}-{}", std::process::id(), now_ms()))
        .as_str()
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraftMeta {
    pub id: String,
    /// 进程实例标识（前端每次启动生成）；列表时据此排除本进程正在编辑的活草稿
    pub instance_id: String,
    /// 草稿对应的原文件路径；未命名文档为 None
    pub origin_path: Option<String>,
    pub display_name: String,
    /// 原文件排版布局（BOM / 换行），恢复时原样带回
    pub layout: Option<DocumentLayout>,
    /// 草稿所基于的磁盘版本内容哈希；恢复后保存时据此走既有冲突检查
    pub base_content_hash: Option<String>,
    pub base_last_modified_ms: Option<u64>,
    /// 最后一次成功写入草稿的时间（服务端时钟）
    pub updated_ms: u64,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraftInput {
    pub id: String,
    pub origin_path: Option<String>,
    pub display_name: String,
    pub layout: Option<DocumentLayout>,
    pub base_content_hash: Option<String>,
    pub base_last_modified_ms: Option<u64>,
    pub content: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraft {
    pub meta: RecoveryDraftMeta,
    pub content: String,
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn drafts_root(app: &AppHandle) -> Result<PathBuf, AppError> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| AppError::Native(e.to_string()))?
        .join(DRAFTS_DIR))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// tmp + rename 原子写：断电最多丢本次，不会写坏旧文件。
fn write_atomic(file: &Path, bytes: &[u8]) -> Result<(), AppError> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let file_name = file
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "draft".into());
    let tmp = file.with_file_name(format!("{file_name}.tmp"));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, file)?;
    Ok(())
}

fn write_draft_at(
    root: &Path,
    input: RecoveryDraftInput,
    now_ms: u64,
    instance_id: &str,
) -> Result<RecoveryDraftMeta, AppError> {
    if !is_valid_id(&input.id) {
        return Err(AppError::validation("草稿编号不合法"));
    }
    if input.content.len() > DRAFT_MAX_BYTES {
        return Err(AppError::validation("草稿超过 16 MB 上限，未写入"));
    }

    let dir = root.join(&input.id);
    fs::create_dir_all(&dir)?;
    // 先正文后元数据：只有 meta 写成功才算一份完整草稿
    write_atomic(&dir.join(CONTENT_FILE), input.content.as_bytes())?;

    let meta = RecoveryDraftMeta {
        id: input.id,
        instance_id: instance_id.to_string(),
        origin_path: input.origin_path,
        display_name: input.display_name,
        layout: input.layout,
        base_content_hash: input.base_content_hash,
        base_last_modified_ms: input.base_last_modified_ms,
        updated_ms: now_ms,
    };
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| AppError::Native(e.to_string()))?;
    write_atomic(&dir.join(META_FILE), &meta_bytes)?;
    Ok(meta)
}

fn read_meta(dir: &Path) -> Option<RecoveryDraftMeta> {
    let bytes = fs::read(dir.join(META_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// 清理 + 列出：
/// - 损坏 / 缺正文的草稿一律清掉（内容已不可信）；
/// - **本进程编写**（各窗口正在编辑的活草稿）既不展示，也绝不参与过期/超量淘汰，
///   否则超 20 份时可能把某个窗口还没再敲字、仍指望它保命的活草稿删掉；
/// - 其余「别的进程遗留」草稿：过期的清掉、超 20 份保留最新，按更新时间倒序返回。
fn list_drafts_at(
    root: &Path,
    now_ms: u64,
    current_instance: &str,
) -> Result<Vec<RecoveryDraftMeta>, AppError> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };

    let mut drafts: Vec<RecoveryDraftMeta> = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let meta = match read_meta(&dir) {
            Some(meta)
                if meta.id.as_str() == entry.file_name().to_string_lossy().as_ref()
                    && dir.join(CONTENT_FILE).is_file() =>
            {
                meta
            }
            _ => {
                let _ = fs::remove_dir_all(&dir);
                continue;
            }
        };
        if meta.instance_id == current_instance {
            continue;
        }
        if now_ms.saturating_sub(meta.updated_ms) > DRAFT_RETENTION_MS {
            let _ = fs::remove_dir_all(&dir);
            continue;
        }
        drafts.push(meta);
    }

    drafts.sort_by(|a, b| b.updated_ms.cmp(&a.updated_ms));
    if drafts.len() > DRAFT_KEEP_MAX {
        for stale in drafts.split_off(DRAFT_KEEP_MAX) {
            let _ = fs::remove_dir_all(root.join(&stale.id));
        }
    }
    Ok(drafts)
}

fn read_draft_at(root: &Path, id: &str) -> Result<RecoveryDraft, AppError> {
    if !is_valid_id(id) {
        return Err(AppError::validation("草稿编号不合法"));
    }
    let dir = root.join(id);
    let meta = read_meta(&dir).ok_or_else(|| AppError::Native("草稿不存在或已损坏".into()))?;
    let content = fs::read_to_string(dir.join(CONTENT_FILE))
        .map_err(|_| AppError::Native("草稿不存在或已损坏".into()))?;
    Ok(RecoveryDraft { meta, content })
}

fn delete_draft_at(root: &Path, id: &str) -> Result<(), AppError> {
    if !is_valid_id(id) {
        return Err(AppError::validation("草稿编号不合法"));
    }
    let dir = root.join(id);
    match fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// 写入（或覆盖本会话同一份）草稿。仅当前端文档脏着且有足够新内容时调用。
#[tauri::command]
pub async fn write_recovery_draft(draft: RecoveryDraftInput, app: AppHandle) -> Result<(), AppError> {
    let root = drafts_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), AppError> {
        let _guard = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        write_draft_at(&root, draft, now_ms(), process_instance_id()).map(|_| ())
    })
    .await
    .map_err(|e| AppError::Native(format!("任务调度失败: {e}")))?
}

/// 删除一份草稿（不存在视为成功）。用户明确保存成功或明确放弃时调用。
#[tauri::command]
pub async fn delete_recovery_draft(id: String, app: AppHandle) -> Result<(), AppError> {
    let root = drafts_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), AppError> {
        let _guard = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        delete_draft_at(&root, &id)
    })
    .await
    .map_err(|e| AppError::Native(format!("任务调度失败: {e}")))?
}

/// 列出可恢复草稿（只读元数据，不读正文），顺手清理过期/损坏/超量项。
#[tauri::command]
pub async fn list_recovery_drafts(app: AppHandle) -> Result<Vec<RecoveryDraftMeta>, AppError> {
    let root = drafts_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<RecoveryDraftMeta>, AppError> {
        let _guard = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        list_drafts_at(&root, now_ms(), process_instance_id())
    })
    .await
    .map_err(|e| AppError::Native(format!("任务调度失败: {e}")))?
}

/// 读取一份草稿的正文与元数据（用户点「恢复」时才调用，启动不读大文件）。
#[tauri::command]
pub async fn read_recovery_draft(id: String, app: AppHandle) -> Result<RecoveryDraft, AppError> {
    let root = drafts_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<RecoveryDraft, AppError> {
        let _guard = IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        read_draft_at(&root, &id)
    })
    .await
    .map_err(|e| AppError::Native(format!("任务调度失败: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("solo-draft-test-{}-{tag}", std::process::id()))
    }

    fn input(id: &str, content: &str) -> RecoveryDraftInput {
        RecoveryDraftInput {
            id: id.to_string(),
            origin_path: Some("C:\\docs\\a.md".to_string()),
            display_name: "a.md".to_string(),
            layout: None,
            base_content_hash: Some("hash-a".to_string()),
            base_last_modified_ms: Some(111),
            content: content.to_string(),
        }
    }

    /// 测试侧统一以实例 "inst-a" 写入；列「可恢复草稿」时以另一实例身份列出
    fn write_draft_at(
        root: &Path,
        input: RecoveryDraftInput,
        now_ms: u64,
    ) -> Result<RecoveryDraftMeta, AppError> {
        super::write_draft_at(root, input, now_ms, "inst-a")
    }

    fn list_for_other(root: &Path, now: u64) -> Result<Vec<RecoveryDraftMeta>, AppError> {
        list_drafts_at(root, now, "other-process")
    }

    #[test]
    fn id_validation_rejects_traversal_and_empty() {
        assert!(is_valid_id("inst1-abc_2"));
        assert!(!is_valid_id(""));
        assert!(!is_valid_id("../evil"));
        assert!(!is_valid_id("a/b"));
        assert!(!is_valid_id("a\\b"));
        assert!(!is_valid_id("a b"));
        assert!(!is_valid_id(&"x".repeat(129)));
    }

    #[test]
    fn write_then_list_and_read_roundtrip() {
        let root = temp_dir("roundtrip");
        let meta = write_draft_at(&root, input("d1", "# 正文"), 1_000).unwrap();
        assert_eq!(meta.updated_ms, 1_000);
        assert_eq!(meta.instance_id, "inst-a");
        assert_eq!(meta.origin_path.as_deref(), Some("C:\\docs\\a.md"));

        let listed = list_for_other(&root, 1_001).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0], meta);

        let draft = read_draft_at(&root, "d1").unwrap();
        assert_eq!(draft.meta, meta);
        assert_eq!(draft.content, "# 正文");
        // tmp 不残留
        assert!(!root.join("d1").join("content.md.tmp").exists());
        assert!(!root.join("d1").join("meta.json.tmp").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overwriting_same_id_updates_content_and_time() {
        let root = temp_dir("overwrite");
        write_draft_at(&root, input("d1", "old"), 100).unwrap();
        write_draft_at(&root, input("d1", "new"), 200).unwrap();
        let draft = read_draft_at(&root, "d1").unwrap();
        assert_eq!(draft.content, "new");
        assert_eq!(draft.meta.updated_ms, 200);
        assert_eq!(list_for_other(&root, 201).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_rejects_invalid_id_and_oversized_content() {
        let root = temp_dir("reject");
        assert!(write_draft_at(&root, input("../x", "a"), 1).is_err());
        assert!(write_draft_at(&root, input("", "a"), 1).is_err());

        let mut big = input("big", "");
        big.content = "a".repeat(DRAFT_MAX_BYTES + 1);
        assert!(write_draft_at(&root, big, 1).is_err());
        assert!(!root.exists(), "被拒绝的写入不应创建目录");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_cleans_corrupt_and_contentless_drafts() {
        let root = temp_dir("corrupt");
        write_draft_at(&root, input("good", "ok"), 100).unwrap();
        // 坏 meta
        let bad = root.join("bad");
        fs::create_dir_all(&bad).unwrap();
        fs::write(bad.join(META_FILE), b"{not json").unwrap();
        fs::write(bad.join(CONTENT_FILE), b"x").unwrap();
        // 缺正文
        let empty = root.join("nocontent");
        fs::create_dir_all(&empty).unwrap();
        fs::write(
            empty.join(META_FILE),
            serde_json::to_vec(&RecoveryDraftMeta {
                id: "nocontent".into(),
                instance_id: "inst-a".into(),
                origin_path: None,
                display_name: "x".into(),
                layout: None,
                base_content_hash: None,
                base_last_modified_ms: None,
                updated_ms: 100,
            })
            .unwrap(),
        )
        .unwrap();

        let listed = list_for_other(&root, 200).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "good");
        assert!(!bad.exists());
        assert!(!empty.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_purges_expired_drafts() {
        let root = temp_dir("expired");
        write_draft_at(&root, input("fresh", "a"), 1_000).unwrap();
        write_draft_at(&root, input("stale", "b"), 1_000).unwrap();
        let fresh_now = 1_000 + DRAFT_RETENTION_MS - 1;
        // 刚好 7 天 1 毫秒后：过期边界
        let expired_now = 1_000 + DRAFT_RETENTION_MS + 1;
        assert_eq!(list_for_other(&root, fresh_now).unwrap().len(), 2);
        let listed = list_for_other(&root, expired_now).unwrap();
        assert!(listed.is_empty());
        assert!(!root.join("fresh").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_keeps_newest_when_over_limit() {
        let root = temp_dir("limit");
        for i in 0..(DRAFT_KEEP_MAX + 1) {
            write_draft_at(&root, input(&format!("d{i:02}"), "x"), 100 + i as u64).unwrap();
        }
        let listed = list_for_other(&root, 10_000).unwrap();
        assert_eq!(listed.len(), DRAFT_KEEP_MAX);
        // 最旧的 d00 被清，最新的 d20 在且排第一
        assert!(!root.join("d00").exists());
        assert!(root.join("d20").exists());
        assert_eq!(listed[0].id, "d20");
        assert!(listed.iter().all(|m| m.id != "d00"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_removes_draft_and_tolerates_missing() {
        let root = temp_dir("delete");
        write_draft_at(&root, input("d1", "x"), 10).unwrap();
        write_draft_at(&root, input("d2", "y"), 10).unwrap();
        delete_draft_at(&root, "d1").unwrap();
        assert!(!root.join("d1").exists());
        assert!(root.join("d2").exists());
        delete_draft_at(&root, "d1").unwrap();
        delete_draft_at(&root, "never-existed").unwrap();
        assert!(delete_draft_at(&root, "../x").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_missing_or_corrupt_returns_error() {
        let root = temp_dir("read-missing");
        assert!(read_draft_at(&root, "none").is_err());
        write_draft_at(&root, input("d1", "x"), 10).unwrap();
        fs::write(root.join("d1").join(CONTENT_FILE), b"").unwrap();
        // 空正文文件仍可读取（内容为空字符串），但 meta 损坏必须报错
        assert_eq!(read_draft_at(&root, "d1").unwrap().content, "");
        fs::write(root.join("d1").join(META_FILE), b"broken").unwrap();
        assert!(read_draft_at(&root, "d1").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn meta_roundtrips_with_layout_and_camel_case() {
        use crate::models::{LineEnding, TextEncoding};
        let mut payload = input("d1", "x");
        payload.layout = Some(DocumentLayout {
            encoding: TextEncoding::Utf8Bom,
            ending: LineEnding::Crlf,
            mixed: true,
        });
        let root = temp_dir("layout");
        write_draft_at(&root, payload, 10).unwrap();
        let draft = read_draft_at(&root, "d1").unwrap();
        assert_eq!(draft.meta.layout.unwrap().encoding, TextEncoding::Utf8Bom);
        let text = fs::read_to_string(root.join("d1").join(META_FILE)).unwrap();
        assert!(text.contains("instanceId"));
        assert!(text.contains("originPath"));
        assert!(text.contains("baseContentHash"));
        assert!(text.contains("updatedMs"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_hides_drafts_written_by_current_process() {
        let root = temp_dir("own-process");
        write_draft_at(&root, input("d1", "x"), 100).unwrap();
        // 本进程写的活草稿不展示、也不删除（同一进程的其他窗口也不该把它当遗留草稿）
        assert!(list_drafts_at(&root, 200, "inst-a").unwrap().is_empty());
        assert!(root.join("d1").exists());
        // 换一个进程（重启后 / 其他进程）能看到
        assert_eq!(list_drafts_at(&root, 200, "next-process").unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn active_own_process_drafts_never_expire_or_get_evicted_by_limit() {
        let root = temp_dir("active-not-evicted");
        // now 对「别的进程」的 1000ms 基准已超 7 天：测试里让别的进程草稿都在 now 附近（新鲜），
        // 只让本进程活草稿自己落在过期时间上，专门验证它不会被过期或超量规则删掉。
        let now = 1_000 + DRAFT_RETENTION_MS;
        super::write_draft_at(&root, input("own-old", "mine"), 0, "me").unwrap();
        for i in 0..25 {
            super::write_draft_at(
                &root,
                input(&format!("other{i:02}"), "x"),
                now - i as u64,
                "other",
            )
            .unwrap();
        }
        let recoverable = list_drafts_at(&root, now, "me").unwrap();
        assert_eq!(recoverable.len(), DRAFT_KEEP_MAX);
        assert!(recoverable.iter().all(|m| m.instance_id == "other"));
        assert!(root.join("own-old").exists(), "本进程活草稿绝不能被清理删掉");
        assert!(!root.join("other24").exists(), "最旧的遗留草稿按上限淘汰");
        let _ = fs::remove_dir_all(&root);
    }
}
