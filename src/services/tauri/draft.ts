import { invokeCommand } from './client';
import { TAURI_COMMANDS } from './command-names';
import type { DocumentLayout } from './document';

/**
 * 未保存内容草稿快照（防丢保险）：Rust 侧落盘 `app_local_data_dir/drafts/<id>/`。
 * 只写 solo 自己数据目录，永不碰用户原文件；详见 docs/PROPOSAL-recovery-draft.md。
 */
export interface RecoveryDraftMeta {
  id: string;
  /** 进程实例标识；列表时据此排除本进程正在编辑的活草稿 */
  instanceId: string;
  /** 草稿对应的原文件路径；未命名文档为 null */
  originPath: string | null;
  displayName: string;
  layout: DocumentLayout | null;
  /** 草稿所基于的磁盘版本哈希；恢复后保存时据此走既有冲突检查 */
  baseContentHash: string | null;
  baseLastModifiedMs: number | null;
  /** 最后一次成功写入草稿的时间（服务端时钟） */
  updatedMs: number;
}

export interface RecoveryDraftInput {
  id: string;
  originPath: string | null;
  displayName: string;
  layout: DocumentLayout | null;
  baseContentHash: string | null;
  baseLastModifiedMs: number | null;
  content: string;
}

export interface RecoveryDraft {
  meta: RecoveryDraftMeta;
  content: string;
}

/** 写入（或覆盖本会话同一份）草稿。仅当前端文档脏着时调用。进程归属由 Rust 侧标记。 */
export async function writeRecoveryDraft(draft: RecoveryDraftInput): Promise<void> {
  await invokeCommand(TAURI_COMMANDS.writeRecoveryDraft, { draft });
}

/** 删除一份草稿（不存在视为成功）。用户明确保存成功或明确放弃时按会话写过的 id 调用。 */
export async function deleteRecoveryDraft(id: string): Promise<void> {
  await invokeCommand(TAURI_COMMANDS.deleteRecoveryDraft, { id });
}

/** 列出可恢复草稿元数据（不读正文），Rust 侧顺手清理过期/损坏/超量项。 */
export async function listRecoveryDrafts(): Promise<RecoveryDraftMeta[]> {
  return invokeCommand<RecoveryDraftMeta[]>(TAURI_COMMANDS.listRecoveryDrafts);
}

/** 读取一份草稿的正文与元数据（用户点「恢复」时才调用）。 */
export async function readRecoveryDraft(id: string): Promise<RecoveryDraft> {
  return invokeCommand<RecoveryDraft>(TAURI_COMMANDS.readRecoveryDraft, { id });
}
