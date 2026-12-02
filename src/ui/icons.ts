/**
 * ============================================================================
 * 文件路径：src/ui/icons.ts
 * 模块职责：统一线性矢量 SVG 图标注册表（零外部字体/CDN 依赖）
 * ----------------------------------------------------------------------------
 * 设计规范：
 * 1. 所有图标严格统一 24x24 视口、1.8px 等宽描边与圆润端点，
 *    继承 currentColor 文本色，自动适配明亮、护眼与暗夜三套主题。
 * 2. 彻底替代 Emoji，保证 Windows / macOS / iOS / Android 跨平台像素级一致，
 *    同时保持离线单文件体积轻盈。
 * ============================================================================
 */

const ICON_PATHS = {
  /** 书本/题库主标识 */
  bookOpen:
    '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  /** 做题/编辑笔 */
  editPen:
    '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  /** 收藏未选中（空心星） */
  star:
    '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  /** 收藏已选中（实心星） */
  starFilled:
    '<polygon fill="currentColor" points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  /** 笔记/文档 */
  fileText:
    '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  /** 重做/回退 */
  rotateCcw:
    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  /** 对勾（答对/判断题正确） */
  check:
    '<polyline points="20 6 9 17 4 12"/>',
  /** 叉号（答错/判断题错误/关闭） */
  xMark:
    '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  /** 明亮主题（太阳） */
  sun:
    '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  /** 暗夜主题（月亮） */
  moon:
    '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  /** 护眼主题（阅读眼睛） */
  eye:
    '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  /** 倒计时时钟 */
  clock:
    '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  /** 连对/效率指示（克制线性闪电） */
  zap:
    '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>'
} as const;

export type IconName = keyof typeof ICON_PATHS;

/**
 * 渲染标准化内联 SVG 图标标签
 * @param name 图标注册名
 * @param className 附加样式类（默认为 icon-svg）
 * @returns 可安全插入模板的 SVG 字符串
 */
export function renderIcon(name: IconName, className = 'icon-svg'): string {
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

