/**
 * ============================================================================
 * 文件路径：src/ui/feedback.ts
 * 模块职责：全局用户反馈、非阻塞 Toast 通知、模态框、抽屉与异步确认弹窗管理
 * ----------------------------------------------------------------------------
 * 本轮升级细节：
 * 1. 修复顶栏自动保存指示器 DOM 结构更新：精准更新 #saveIndicatorText 文本与
 *    #saveIndicator 状态类及悬停提示 title，完整保留独立 CSS 指示圆点 .save-dot，
 *    避免覆盖容器 innerHTML/textContent 导致圆点丢失。
 * 2. 提供企业级 Promise<boolean> 异步确认弹窗，彻底替代原生阻断式 confirm。
 * 3. Toast 通知队列自动限流与平滑退场，确保长时间高频操作下界面始终清爽。
 * ============================================================================
 */

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export interface ConfirmDialogOptions {
  /** 弹窗标题（默认「操作确认」） */
  title?: string;
  /** 详细确认说明文字 */
  message: string;
  /** 确认按钮文案（默认「确认」） */
  confirmText?: string;
  /** 取消按钮文案（默认「取消」） */
  cancelText?: string;
  /** 是否属于高危破坏性操作（true 时确认按钮切换为红色警示样式） */
  danger?: boolean;
}

class FeedbackManager {
  /** 当前挂起的异步确认弹窗 Promise 结算句柄 */
  private pendingConfirmResolver: ((confirmed: boolean) => void) | null = null;

  /**
   * 弹出顶部非阻塞 Toast 轻提示
   * @param message 提示内容
   * @param level 提示级别（info / success / warning / error）
   * @param durationMs 停留显示时长（毫秒）
   */
  public toast(message: string, level: ToastLevel = 'info', durationMs = 2400): void {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    const item = document.createElement('div');
    item.className = `toast ${level}`;
    item.textContent = message;
    container.appendChild(item);

    // 限制同时可见的 Toast 数量不超过 3 条，防止高频操作堆叠遮挡题干
    while (container.children.length > 3) {
      container.firstElementChild?.remove();
    }

    window.setTimeout(() => {
      item.style.opacity = '0';
      item.style.transform = 'translateY(-6px)';
      item.style.transition = 'opacity 0.18s ease, transform 0.18s ease';
      window.setTimeout(() => item.remove(), 200);
    }, durationMs);
  }

  /**
   * 打开指定 ID 的模态弹窗
   */
  public openModal(modalId: string): void {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    modal.classList.remove('hidden');
  }

  /**
   * 关闭指定 ID 的模态弹窗（若为确认框则同步按「取消」结算）
   */
  public closeModal(modalId: string): void {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    modal.classList.add('hidden');
    if (modalId === 'confirmModal') {
      this.resolveConfirm(false);
    }
  }

  /**
   * 关闭全部当前处于打开状态的模态弹窗（响应 Esc 键）
   */
  public closeAllModals(): void {
    document.querySelectorAll<HTMLElement>('.modal-overlay:not(.hidden)').forEach((el) => {
      el.classList.add('hidden');
    });
    this.resolveConfirm(false);
  }

  /**
   * 判断当前是否存在任意打开中的模态弹窗（用于阻止全局刷题快捷键穿透）
   */
  public isAnyModalOpen(): boolean {
    return document.querySelector('.modal-overlay:not(.hidden)') !== null;
  }

  /**
   * 弹出异步确认对话框并返回 Promise<boolean>
   * 说明：若前一个确认框尚未关闭，先自动按 false 结算，避免 Promise 永久悬挂
   */
  public confirm(options: ConfirmDialogOptions): Promise<boolean> {
    if (this.pendingConfirmResolver) {
      this.resolveConfirm(false);
    }

    const modal = document.getElementById('confirmModal');
    const titleEl = document.getElementById('confirmModalTitle');
    const msgEl = document.getElementById('confirmModalMessage');
    const okBtn = document.getElementById('btnConfirmOk') as HTMLButtonElement | null;
    const cancelBtn = document.getElementById('btnConfirmCancel') as HTMLButtonElement | null;

    if (!modal || !titleEl || !msgEl || !okBtn || !cancelBtn) {
      return Promise.resolve(window.confirm(options.message));
    }

    titleEl.textContent = options.title || '操作确认';
    msgEl.textContent = options.message;
    okBtn.textContent = options.confirmText || '确认';
    cancelBtn.textContent = options.cancelText || '取消';
    okBtn.className = options.danger ? 'btn btn-danger-outline' : 'btn btn-primary';

    modal.classList.remove('hidden');
    window.setTimeout(() => okBtn.focus(), 30);

    return new Promise<boolean>((resolve) => {
      this.pendingConfirmResolver = resolve;
    });
  }

  /**
   * 结算挂起的确认弹窗并隐藏窗口
   */
  public resolveConfirm(result: boolean): void {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.classList.add('hidden');
    if (this.pendingConfirmResolver) {
      const resolver = this.pendingConfirmResolver;
      this.pendingConfirmResolver = null;
      resolver(result);
    }
  }

  /**
   * 展开移动端左侧答题卡抽屉
   */
  public openMobileDrawer(): void {
    document.getElementById('sidebarDrawer')?.classList.add('drawer-open');
    document.getElementById('drawerBackdrop')?.classList.add('open');
  }

  /**
   * 收起移动端左侧答题卡抽屉
   */
  public closeMobileDrawer(): void {
    document.getElementById('sidebarDrawer')?.classList.remove('drawer-open');
    document.getElementById('drawerBackdrop')?.classList.remove('open');
  }

  /**
   * 更新顶栏自动保存指示器的视觉圆点状态与精简文本
   * 注意：仅操作子元素 #saveIndicatorText 与容器状态类，确保 .save-dot 不被覆盖
   */
  public updateSaveIndicator(status: 'saving' | 'saved' | 'error', label: string): void {
    const wrapper = document.getElementById('saveIndicator');
    const textEl = document.getElementById('saveIndicatorText');
    if (!wrapper) return;

    wrapper.classList.remove('saving', 'error');
    if (status === 'saving') wrapper.classList.add('saving');
    if (status === 'error') wrapper.classList.add('error');
    wrapper.title = `自动保存状态：${label}`;

    if (textEl) {
      textEl.textContent = label;
    }
  }
}

/** 导出全局用户反馈管理单例 */
export const FeedbackUI = new FeedbackManager();

