import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTheme, getPresetTheme, importTheme } from '../manager';

const mocks = vi.hoisted(() => ({
  toggleMock: vi.fn(),
  addClassMock: vi.fn(),
  removeClassMock: vi.fn(),
  setPropertyMock: vi.fn(),
  querySelectorMock: vi.fn((): unknown => null),
  localStorageSetItemMock: vi.fn(),
  setCurrentWindowThemeMock: vi.fn(),
  setCurrentWindowBackgroundColorMock: vi.fn(),
}));

vi.mock('../../services/tauri/window', () => ({
  setCurrentWindowTheme: mocks.setCurrentWindowThemeMock,
  setCurrentWindowBackgroundColor: mocks.setCurrentWindowBackgroundColorMock,
}));

beforeEach(() => {
  mocks.toggleMock.mockReset();
  mocks.addClassMock.mockReset();
  mocks.removeClassMock.mockReset();
  mocks.setPropertyMock.mockReset();
  mocks.querySelectorMock.mockReset();
  mocks.querySelectorMock.mockReturnValue(null);
  mocks.localStorageSetItemMock.mockReset();
  mocks.setCurrentWindowThemeMock.mockReset();
  mocks.setCurrentWindowBackgroundColorMock.mockReset();
  vi.stubGlobal('document', {
    documentElement: {
      classList: {
        toggle: mocks.toggleMock,
        add: mocks.addClassMock,
        remove: mocks.removeClassMock,
      },
      style: {
        setProperty: mocks.setPropertyMock,
        getPropertyValue: vi.fn(() => ''),
        removeProperty: vi.fn(),
      },
      getBoundingClientRect: vi.fn(),
    },
    // triggerContentCrossfade 在测试无 .mk-editor 时安全跳过
    querySelector: mocks.querySelectorMock,
  });
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(),
    setItem: mocks.localStorageSetItemMock,
    removeItem: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('theme manager', () => {
  it('applies dark themes through a single appearance flag', () => {
    const theme = getPresetTheme('scholar-dark');
    expect(theme).toBeTruthy();

    applyTheme(theme!);

    expect(mocks.toggleMock).toHaveBeenCalledWith('dark', true);
    expect(mocks.setPropertyMock).toHaveBeenCalledWith('--bg-color', theme!.colors.bgColor);
  });

  it('applies light themes without the dark class', () => {
    const theme = getPresetTheme('default-light');
    expect(theme).toBeTruthy();

    applyTheme(theme!);

    expect(mocks.toggleMock).toHaveBeenCalledWith('dark', false);
  });

  it('imports legacy theme files as a single appearance theme', () => {
    const imported = importTheme(
      JSON.stringify({
        id: 'legacy-demo',
        name: 'Legacy Demo',
        type: 'custom',
        light: getPresetTheme('default-light')!.colors,
        dark: getPresetTheme('scholar-dark')!.colors,
      }),
      'dark',
    );

    expect(imported).toMatchObject({
      id: 'legacy-demo',
      name: 'Legacy Demo',
      type: 'custom',
      appearance: 'dark',
      colors: getPresetTheme('scholar-dark')!.colors,
    });
  });

  it('--success-color 随主题注入且跨主题不同（已保存态跟随主题）', () => {
    const light = getPresetTheme('default-light')!;
    const dark = getPresetTheme('scholar-dark')!;

    applyTheme(light);
    const lightSuccess = mocks.setPropertyMock.mock.calls.find(
      (c) => c[0] === '--success-color',
    )?.[1];
    mocks.setPropertyMock.mockClear();
    applyTheme(dark);
    const darkSuccess = mocks.setPropertyMock.mock.calls.find(
      (c) => c[0] === '--success-color',
    )?.[1];

    expect(lightSuccess).toBeTruthy();
    expect(darkSuccess).toBeTruthy();
    expect(lightSuccess).not.toEqual(darkSuccess);
  });

  it('切到不声明可选字段的主题时，清掉上一个主题的行内值（防残留）', () => {
    // 状态化 style：模拟真实 documentElement.style 的写 / 读 / 删
    // （beforeEach 的 getPropertyValue 恒返回 ''，走不到清除分支，必须换成有状态的）
    const store: Record<string, string> = {};
    vi.stubGlobal('document', {
      documentElement: {
        classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
        style: {
          setProperty: (k: string, v: string) => {
            store[k] = v;
          },
          getPropertyValue: (k: string) => store[k] ?? '',
          removeProperty: (k: string) => {
            delete store[k];
          },
        },
        getBoundingClientRect: vi.fn(),
      },
      querySelector: vi.fn(() => null),
    });

    const base = getPresetTheme('default-light')!;
    // 主题 A：声明可选项 surfaceAltColor
    applyTheme({ ...base, colors: { ...base.colors, surfaceAltColor: '#123456' } });
    expect(store['--surface-alt']).toBe('#123456');

    // 主题 B：不声明 ⇒ 行内值必须被清掉，回落 :root 的派生默认值。
    // 曾是真实 bug：注入「只增不删」⇒ 切主题后光标色 / 容器底色残留上一个主题的。
    applyTheme(base);
    expect(store['--surface-alt']).toBeUndefined();
  });

  it('启动无动画应用：压住整窗过渡后立即放开，不挂主题过渡类、不触发内容淡入', () => {
    const theme = getPresetTheme('graphite-light')!;
    const editorClassAdd = vi.fn();
    mocks.querySelectorMock.mockReturnValue({ classList: { add: editorClassAdd, remove: vi.fn() } });

    applyTheme(theme, { animate: false });

    // 压过渡类先加后移除（强制重排吸收终态后放开）
    expect(mocks.addClassMock).toHaveBeenCalledWith('theme-no-transition');
    expect(mocks.removeClassMock).toHaveBeenCalledWith('theme-no-transition');
    // 不挂主题过渡类（那是手动切换的动画路径）
    expect(mocks.addClassMock).not.toHaveBeenCalledWith('theme-transitioning');
    // 颜色仍照常注入并写预绘数据
    expect(mocks.setPropertyMock).toHaveBeenCalledWith('--bg-color', theme.colors.bgColor);
    expect(mocks.localStorageSetItemMock).toHaveBeenCalled();
    // 不触发编辑区内容淡入
    expect(editorClassAdd).not.toHaveBeenCalled();
  });

  // 注：原先三条 `--dirty-color` 用例已随该 token 一并移除（2026-10-13）——
  // 状态栏「未保存」色改为跟随主题主色（--primary-color），主题不再注入该变量。
});
