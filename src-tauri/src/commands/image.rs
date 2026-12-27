use crate::commands::document::mime_to_extension;
use crate::error::AppError;
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager};
use url::Url;

const MAX_REMOTE_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// remote-image-cache 磁盘缓存容量上限：超限后按 mtime 从旧到新删除。
const MAX_REMOTE_IMAGE_CACHE_BYTES: u64 = 200 * 1024 * 1024;
/// 清理时跳过最近写入的文件：避免删掉双开实例/本进程启动早期正在拉取的图片。
const RECENT_CACHE_GRACE: Duration = Duration::from_secs(10 * 60);
static IMAGE_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// 判断主机名是否指向本机/内网（SSRF 常见跳板）。
/// 只覆盖字面量形式；域名解析后的内网地址（DNS rebinding）不在本函数职责内，
/// 因为那需要自建解析 + 连接层校验，收益不匹配本地编辑器面临的威胁模型。
fn is_blocked_host(host: &str) -> bool {
    // 去掉 IPv6 的字面量方括号：url crate 返回 [::1] 形式
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let name = bare.trim_end_matches('.').to_ascii_lowercase();

    if name == "localhost" || name.ends_with(".localhost") || name.ends_with(".local")
        || name.ends_with(".internal")
        || name == "metadata.google.internal"
    {
        return true;
    }

    match name.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_multicast()
        }
        Ok(IpAddr::V6(ip)) => {
            if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
                return true;
            }
            // IPv4 内嵌地址（::ffff:127.0.0.1 与旧的 ::127.0.0.1）按 IPv4 规则判
            if let Some(v4) = ip.to_ipv4() {
                return v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified();
            }
            // fc00::/7 唯一本地；fe80::/10 链路本地（含云元数据常用的 fd00:ec2::254）
            let first = ip.segments()[0];
            (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
        Err(_) => false,
    }
}

/// 远程图片地址的放行规则（首跳与每一跳重定向共用）：只允许 http/https，且主机不能是
/// 字面量的本机/内网地址。返回静态文案，便于重定向策略直接引用。
fn check_remote_image_url(url: &Url) -> Result<(), &'static str> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅支持 http/https 图片链接");
    }
    match url.host_str() {
        Some(host) if is_blocked_host(host) => {
            Err("出于安全考虑，不加载本机或内网地址的图片")
        }
        Some(_) => Ok(()),
        None => Err("图片 URL 缺少主机名"),
    }
}

/// 校验远程图片 URL：在发起请求前把关，避免恶意文档诱导编辑器对本地服务或云元数据端点代发请求。
fn validate_remote_image_url(raw: &str) -> Result<Url, AppError> {
    let url = Url::parse(raw.trim()).map_err(|_| AppError::validation("无效的图片 URL"))?;
    check_remote_image_url(&url).map_err(AppError::validation)?;
    Ok(url)
}

/// 请求超时。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 最多跟随几跳重定向（与字体下载同口径）。
const MAX_REDIRECTS: usize = 10;

/// 重定向策略：每一跳都过同一套地址校验。reqwest 默认会跟最多 10 跳且不限目标主机，
/// 只校验首跳时，公网图片 302 到 `http://127.0.0.1:…` 就能把「不替恶意文档访问内网」绕过去
///（字体下载在审计 R-4 已为同类问题加过策略）。
fn image_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error("图片重定向次数过多")
        } else if let Err(message) = check_remote_image_url(attempt.url()) {
            attempt.error(message)
        } else {
            attempt.follow()
        }
    })
}

/// 图片客户端的装配（超时、UA、重定向策略都在这里定死）。测试用它另起一个不走系统代理的实例。
fn image_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .timeout(REQUEST_TIMEOUT)
        .redirect(image_redirect_policy())
}

fn image_client() -> Result<reqwest::Client, AppError> {
    if let Some(client) = IMAGE_CLIENT.get() {
        return Ok(client.clone());
    }

    let client = image_client_builder()
        .build()
        .map_err(|error| AppError::Network(format!("创建客户端失败: {}", error)))?;

    let _ = IMAGE_CLIENT.set(client);
    IMAGE_CLIENT
        .get()
        .cloned()
        .ok_or_else(|| AppError::Network("图片客户端初始化失败".to_string()))
}

/// 对 URL 做稳定哈希，用作缓存文件名
fn url_hash(url: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    url.hash(&mut hasher);
    hasher.finish()
}

/// 异步获取网络图片，落盘缓存后返回本地文件路径。
/// 前端通过 `toAssetUrl(path)` 转为 asset:// URL 直接显示。
/// IPC 只传几十字节路径，不再传 base64 数据。
#[tauri::command]
pub async fn fetch_remote_image(app: AppHandle, url: String) -> Result<String, AppError> {
    // 校验通过后再发请求；请求与 Referer 都用校验后的规范化 URL，做到「校验什么就请求什么」
    let validated = String::from(validate_remote_image_url(&url)?);
    let client = image_client()?;
    let mut response = client
        .get(&validated)
        .header("Referer", &validated)
        .header(
            "Accept",
            "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        )
        .send()
        .await
        .map_err(|error| AppError::Network(format!("请求失败: {}", error)))?;

    let status = response.status();
    if !status.is_success() {
        return Err(AppError::Network(format!("HTTP 错误: {}", status)));
    }

    if let Some(content_length) = response.content_length() {
        if content_length > MAX_REMOTE_IMAGE_BYTES as u64 {
            return Err(AppError::Network(format!(
                "图片过大: {} bytes，最大支持 {} bytes",
                content_length, MAX_REMOTE_IMAGE_BYTES
            )));
        }
    }

    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .to_string();

    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| AppError::Network(format!("读取响应失败: {}", error)))?
    {
        if bytes.len() + chunk.len() > MAX_REMOTE_IMAGE_BYTES {
            return Err(AppError::Network(format!(
                "图片过大: 超过 {} bytes",
                MAX_REMOTE_IMAGE_BYTES
            )));
        }
        bytes.extend_from_slice(&chunk);
    }

    // 落盘缓存：以 URL 哈希命名，已存在则跳过写盘。
    // 磁盘 IO（建目录 + 写 ≤10MB）放 spawn_blocking，不压 tokio worker 线程（对齐 #2 标准）。
    let cache_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| AppError::Native(format!("获取缓存目录失败: {}", e)))?
        .join("remote-image-cache");
    let cached = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, AppError> {
        fs::create_dir_all(&cache_dir)?;
        let ext = mime_to_extension(&content_type);
        let file_name = format!("{:x}.{}", url_hash(&url), ext);
        let cached = cache_dir.join(&file_name);
        if !cached.exists() {
            fs::write(&cached, &bytes)?;
        }
        Ok(cached)
    })
    .await
    .map_err(|e| AppError::Native(format!("任务调度失败: {}", e)))??;

    // 授权 asset 协议作用域
    app.asset_protocol_scope().allow_file(&cached)?;

    // 只回传路径（几十字节），不再回传 base64（十几 MB）
    Ok(cached.to_string_lossy().to_string())
}

/// 纯函数：给定缓存文件清单 (路径, mtime, 大小)，算出超容量时需删除的最旧文件。
/// 排序按 mtime 从旧到新，跳过 RECENT_CACHE_GRACE 内刚写入的文件。
fn plan_cache_eviction(
    mut files: Vec<(PathBuf, SystemTime, u64)>,
    now: SystemTime,
) -> Vec<PathBuf> {
    files.sort_by_key(|(_, mtime, _)| *mtime);
    let mut total: u64 = files.iter().map(|(_, _, size)| size).sum();
    let mut to_delete = Vec::new();
    for (path, mtime, size) in files {
        if total <= MAX_REMOTE_IMAGE_CACHE_BYTES {
            break;
        }
        let is_recent = now
            .duration_since(mtime)
            .map(|age| age < RECENT_CACHE_GRACE)
            .unwrap_or(false);
        if is_recent {
            continue;
        }
        total = total.saturating_sub(size);
        to_delete.push(path);
    }
    to_delete
}

/// 启动时后台清理 remote-image-cache 磁盘缓存：超容量上限则删最旧文件。
/// 缓存 miss 后会重新下载，删除只影响下次加载速度，无数据丢失风险。
/// 由 lib.rs setup 调用（一次性，不重复调度）。
pub fn cleanup_remote_image_cache(app: &AppHandle) {
    let cache_dir = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("remote-image-cache"));
    let Some(cache_dir) = cache_dir else { return };
    std::thread::spawn(move || {
        let now = SystemTime::now();
        let mut files = Vec::new();
        if let Ok(entries) = fs::read_dir(&cache_dir) {
            for entry in entries.flatten() {
                let Ok(metadata) = entry.metadata() else { continue };
                if !metadata.is_file() {
                    continue;
                }
                let Ok(mtime) = metadata.modified() else { continue };
                files.push((entry.path(), mtime, metadata.len()));
            }
        }
        for path in plan_cache_eviction(files, now) {
            let _ = fs::remove_file(path);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{image_client_builder, plan_cache_eviction, validate_remote_image_url, MAX_REMOTE_IMAGE_BYTES};
    use std::path::PathBuf;
    use std::time::{Duration, SystemTime};

    /// 起一个本地 HTTP 服务：对前两个连接都回 302 到 `location`，返回首跳地址。
    /// 用来模拟「公网图片 302 到内网」：首跳直连本机（测试里绕开首跳校验），看后续跳会不会被拦。
    fn spawn_redirecting_server(location: String) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let Ok(mut stream) = stream else { continue };
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let response = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        format!("http://{addr}/start.png")
    }

    /// 把错误连同它的 source 链拼成一段文本：reqwest 的重定向错误把原因放在 source 里。
    fn error_text(error: &(dyn std::error::Error + 'static)) -> String {
        let mut text = error.to_string();
        let mut source = error.source();
        while let Some(inner) = source {
            text.push_str(&inner.to_string());
            source = inner.source();
        }
        text
    }

    #[test]
    fn validate_remote_image_url_allows_public_urls() {
        for ok in [
            "https://example.com/a.png",
            "http://example.com/a.png",
            " https://example.com/a.png ",
        ] {
            assert!(validate_remote_image_url(ok).is_ok(), "expected ok for {ok}");
        }
    }

    #[test]
    fn validate_remote_image_url_rejects_non_http_scheme() {
        for bad in [
            "file:///C:/Windows/win.ini",
            "ftp://example.com/a.png",
            "gopher://example.com:70/a",
            "not a url",
        ] {
            assert!(
                validate_remote_image_url(bad).is_err(),
                "expected rejection for {bad}"
            );
        }
    }

    #[test]
    fn validate_remote_image_url_rejects_loopback_and_private_hosts() {
        for bad in [
            "http://127.0.0.1:8080/a.png",
            "http://localhost:3000/a.png",
            "http://0.0.0.0/a.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/a.png",
            "http://192.168.1.1/a.png",
            "http://172.16.3.2/a.png",
            "http://[::1]:8080/a.png",
            "http://[fd00:ec2::254]/a.png",
            "http://[::ffff:127.0.0.1]/a.png",
            "http://myhost.local/a.png",
            "http://svc.internal/a.png",
        ] {
            assert!(
                validate_remote_image_url(bad).is_err(),
                "expected SSRF rejection for {bad}"
            );
        }
    }

    #[test]
    fn remote_image_cap_is_ten_megabytes() {
        assert_eq!(MAX_REMOTE_IMAGE_BYTES, 10 * 1024 * 1024);
    }

    /// 重定向到本机/内网地址必须被拦下。
    ///
    /// 做法是真的发一次请求：本地起一个只回 302 的服务，首跳直连它（绕开首跳校验），
    /// 302 指向 `127.0.0.1`——只有「每一跳都校验」才拦得住，只校验首跳的旧实现会跟过去。
    #[tokio::test]
    async fn redirect_to_blocked_host_is_rejected() {
        let first_hop = spawn_redirecting_server("http://127.0.0.1:9/secret.png".to_string());
        let client = image_client_builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();

        let error = client.get(&first_hop).send().await.unwrap_err();

        assert!(
            error_text(&error).contains("不加载本机或内网地址的图片"),
            "应被重定向策略拦下，实际: {error}"
        );
    }

    fn entry(name: &str, age: Duration, size: u64) -> (PathBuf, SystemTime, u64) {
        (
            PathBuf::from(format!("remote-image-cache/{name}")),
            SystemTime::now() - age,
            size,
        )
    }

    #[test]
    fn cache_eviction_deletes_oldest_first_until_under_budget() {
        let files = vec![
            entry("old.img", Duration::from_secs(90 * 24 * 3600), 80 * 1024 * 1024),
            entry("mid.img", Duration::from_secs(30 * 24 * 3600), 80 * 1024 * 1024),
            entry("new.img", Duration::from_secs(2 * 24 * 3600), 80 * 1024 * 1024),
        ];
        let now = SystemTime::now();
        // 总量 240MB > 200MB：删最旧的 old.img 后余 160MB，达标即停
        let deleted = plan_cache_eviction(files, now);
        assert_eq!(deleted.len(), 1);
        assert!(deleted[0].ends_with("old.img"));
    }

    #[test]
    fn cache_eviction_skips_recently_written_files() {
        let files = vec![
            entry("old.img", Duration::from_secs(90 * 24 * 3600), 1024 * 1024),
            entry("just-fetched.img", Duration::from_secs(60), 250 * 1024 * 1024),
        ];
        let now = SystemTime::now();
        // 总量 251MB 超限：删掉 old.img 后仍超，但唯一大头在宽限期内——
        // 不删它，宁可暂留超限（缓存 miss 会重取，不构成风险）
        let deleted = plan_cache_eviction(files, now);
        assert_eq!(deleted.len(), 1);
        assert!(deleted[0].ends_with("old.img"));
    }

    #[test]
    fn cache_eviction_noop_when_under_budget() {
        let files = vec![entry("small.img", Duration::from_secs(90 * 24 * 3600), 1024)];
        let deleted = plan_cache_eviction(files, SystemTime::now());
        assert!(deleted.is_empty());
    }
}
