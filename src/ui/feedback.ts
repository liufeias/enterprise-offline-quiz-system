/**
 * ============================================================================
 * 文件路径：src/ui/feedback.ts
 * 模块职责：全局用户反馈、非阻塞通知、模态框、抽屉与异步确认弹窗管理器
 * ----------------------------------------------------------------------------
 * 设计亮点：
 * 1. 完全替代原生阻断式 window.alert / window.confirm，提供视觉统一、支持键盘
 *    Esc 取消与无障碍 ARIA 属性的企业级异步确认对话框（Promise<boolean>）。
 * 2. Toast 队列自动限流（最多同时展示 3 条），避免高频操作时消息堆叠遮挡正文。
 * 3. 统一托管顶部「自动保存状态指示器」，让用户对每一步刷题落盘状态清晰可见。
 * ============================================================================
 */

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export interface ConfirmDialogOptions {
  /** 弹窗标题（默认「操作确认」） */
  title?: string;
  /** 确认正文说明 */
  message: string;
  /** 确认按钮文案（默认「确认」） */
  confirmText?: string;
  /** 取消按钮文案（默认「取消」） */
  cancelText?: string;
  /** 是否为高危破坏性操作（为 true 时确认按钮切换为醒目警示样式） */
  danger?: boolean;
}

class FeedbackManager {
  /** 当前挂起的异步确认框回调句柄，防止重复弹窗引发 Promise 悬挂 */
  private pendingConfirmResolver: ((confirmed: boolean) => void) | null = null;

  /**
   * 弹出顶部非阻塞 Toast 轻提示
   * @param message 提示文案
   * @param level 提示级别
   * @param durationMs 停留毫秒数（默认 2600ms）
   */
  public toast(message: string, level: ToastLevel = 'info', durationMs = 2600): void {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    const el = document.createElement('div');
    el.className = `toast ${level}`;
    el.textContent = message;
    container.appendChild(el);

    // 限制同时可见的 Toast 数量上限，保持画面整洁
    while (container.children.length > 3) {
      container.firstElementChild?.remove();
    }

    window.setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(-6px)';
      el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
      window.setTimeout(() => el.remove(), 220);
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
   * 关闭指定 ID 的模态弹窗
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
   * 关闭所有当前打开的模态弹窗（响应 Esc 快捷键）
   */
  public closeAllModals(): void {
    document.querySelectorAll('.modal-overlay:not(.hidden)').forEach((el) => {
      el.classList.add('hidden');
    });
    this.resolveConfirm(false);
  }

  /**
   * 检查当前是否存在任意处于打开状态的模态弹窗
   */
  public isAnyModalOpen(): boolean {
    return document.querySelector('.modal-overlay:not(.hidden)') !== null;
  }

  /**
   * 弹出异步确认对话框，返回 Promise<boolean>
   * 说明：若前一个确认框尚未关闭，先自动将其按「取消」结算，杜绝状态锁死。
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
    // 将键盘焦点移至确认按钮，提升键盘操作体验
    window.setTimeout(() => okBtn.focus(), 30);

    return new Promise<boolean>((resolve) => {
      this.pendingConfirmResolver = resolve;
    });
  }

  /**
   * 结算挂起的确认对话框结果并关闭窗口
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
   * 更新顶部导航栏的自动保存状态指示器
   */
  public updateSaveIndicator(status: 'saving' | 'saved' | 'error', label: string): void {
    const el = document.getElementById('saveIndicator');
    if (!el) return;
    el.textContent = label;
    el.classList.remove('saving', 'error');
    if (status === 'saving') el.classList.add('saving');
    if (status === 'error') el.classList.add('error');
  }
}

/** 导出全局反馈管理单例 */
export const FeedbackUI = new FeedbackManager();

