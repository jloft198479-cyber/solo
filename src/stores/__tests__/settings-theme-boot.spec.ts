// @vitest-environment happy-dom
/**
 * 冷启动主题首屏锁（2026-12-27 冷启动主题闪变修复）：
 * 1. initThemeOnly 必须走无动画路径（animate: false），且能解析自定义主题；
 * 2. 窗口可见后的 init() 不得再重复调用 applyTheme（旧实现二次注入并重放淡入）；
 * 3. 字号覆盖不随去重被跳过。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const disk: { settings?: Record<string, unknown> } = {};

vi.mock('../../services/tauri/store', () => ({
  readStoredSettings: vi.fn(async () => (disk.settings ? { ...disk.settings } : undefined)),
  writeStoredSettings: vi.fn(async (s: unknown) => {
    disk.settings = { ...(s as Record<string, unknown>) };
  }),
  reloadStoredSettings: vi.fn(async () => {}),
  readStoredFocusMode: vi.fn(async () => undefined),
  writeStoredFocusMode: vi.fn(async () => {}),
}));

vi.mock('../../services/tauri/window', () => ({
  setCurrentWindowTheme: vi.fn(async () => {}),
  setCurrentWindowBackgroundColor: vi.fn(async () => {}),
  setCurrentWindowAlwaysOnTop: vi.fn(async () => {}),
}));

vi.mock('../../themes/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../themes/manager')>();
  return { ...actual, applyTheme: vi.fn() };
});

import { applyTheme, getPresetTheme, type ApplyThemeOptions } from '../../themes/manager';
import type { Theme } from '../../themes/types';
import { useSettingsStore } from '../settings';

function mockCalls() {
  return vi.mocked(applyTheme).mock.calls as unknown as Array<[Theme, ApplyThemeOptions?]>;
}

beforeEach(() => {
  setActivePinia(createPinia());
  disk.settings = undefined;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('冷启动主题首屏', () => {
  it('首屏无动画应用所选自定义主题；窗口可见后的 init() 不再重复应用', async () => {
    const base = getPresetTheme('default-light')!;
    disk.settings = {
      activeThemeId: 'custom-boot',
      customThemes: [
        {
          id: 'custom-boot',
          name: 'Boot',
          type: 'custom',
          appearance: 'dark',
          colors: { ...base.colors, bgColor: '#123456' },
        },
      ],
      fontSize: 18,
      lineHeight: null,
      configVersion: 12,
    };

    const store = useSettingsStore();
    await store.initThemeOnly();

    // 首屏就解析到自定义主题（不回落默认主题），并要求无动画
    expect(applyTheme).toHaveBeenCalledTimes(1);
    const [theme, options] = mockCalls()[0];
    expect(theme.id).toBe('custom-boot');
    expect(options).toEqual({ animate: false });
    expect(store.currentTheme?.id).toBe('custom-boot');

    // 窗口可见后的完整 init：主题未变，不再第二次应用（不再重放淡入）
    await store.init();
    expect(applyTheme).toHaveBeenCalledTimes(1);
    // 用户字号覆盖照常执行（不随去重被跳过）
    expect(document.documentElement.style.getPropertyValue('--mk-font-size')).toBe('18px');
  });

  it('手动切换主题仍走默认动画路径', async () => {
    disk.settings = { activeThemeId: 'graphite-light', customThemes: [], configVersion: 12 };

    const store = useSettingsStore();
    await store.initThemeOnly();
    await store.init();
    store.setColorTheme('scholar-light');

    const calls = mockCalls();
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[calls.length - 1][1]).toEqual({});
  });
});
