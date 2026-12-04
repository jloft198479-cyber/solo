; 安装后：修复文件关联图标、添加右键"新建"菜单、清理旧重复项
!macro NSIS_HOOK_POSTINSTALL
  ; 仅 .md 注册 ShellNew（右键"新建"菜单）
  WriteRegStr HKCU "Software\Classes\.md\ShellNew" "NullFile" ""

  ; 清理旧版可能残留的 .markdown ShellNew，避免两个重复项
  DeleteRegKey HKCU "Software\Classes\.markdown\ShellNew"

  ; DefaultIcon 整体覆盖成「路径,0」——显式指定图标索引，且**不是追加**。
  ;
  ; 旧写法是「读出旧值再写 "$0,0"」⇒ 每装一次多一个 ",0"，累积成
  ; "D:\solo\solo.exe,0,0,0,..."（2026-12-04 本机实测：14 个 0）。后果两条，都是静默的：
  ;   ① Windows 解析这种图标串失败 ⇒ .md 文件图标回落成通用空白白页（用户侧表现为「图标消失」）；
  ;   ② Rust 侧 association_is_current 永远判不一致 ⇒ 每次启动都重写并广播 SHChangeNotify
  ;      ⇒ 桌面所有文件夹闪动（KNOWN-ISSUES §二 #21 的复发路径）。
  ;
  ; 现在写死为与 Rust 运行时逐字节一致的形状：
  ;   Rust：format!("{},0", current_exe()) ⇒ D:\solo\solo.exe,0
  ;   本宏：$INSTDIR\${MAINBINARYNAME}.exe,0
  ; （${MAINBINARYNAME} 由 Tauri 安装器模板定义，见 installer.nsi 的 !define；
  ;   同一份安装器里 Tauri 自己写 solo文档 关联时用的也是这个拼法。）
  WriteRegStr HKCU "Software\Classes\solo.markdown\DefaultIcon" "" "$INSTDIR\${MAINBINARYNAME}.exe,0"

  ; 通知 Explorer 刷新，立即生效
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

; 卸载后：清理 solo 注册的 ShellNew、DefaultIcon
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\.md\ShellNew"
  DeleteRegKey HKCU "Software\Classes\.markdown\ShellNew"
!macroend
