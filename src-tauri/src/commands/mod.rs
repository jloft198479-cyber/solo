pub mod clipboard;
pub mod desktop;
pub mod document;
pub mod draft;
pub mod font;
pub mod image;
pub mod session;
pub mod window;

pub use desktop::{register_shell_new, unregister_shell_new};
pub use document::{
    authorize_image_asset, get_file_mtime, import_document_image, list_markdown_files,
    open_document, rename_file, resolve_image_display, reveal_document_in_folder,
    save_clipboard_image, save_document, sync_wikilinks_on_rename,
};
pub use draft::{
    delete_recovery_draft, list_recovery_drafts, read_recovery_draft, write_recovery_draft,
};
pub use font::{fetch_font_data, get_cached_font_path, read_font_bytes};
pub use image::fetch_remote_image;
pub use session::{read_document_session, record_document_session};
pub use window::{
    attach_window_events, report_window_close, request_app_quit, set_window_background_color,
};
pub use clipboard::read_clipboard_html;
