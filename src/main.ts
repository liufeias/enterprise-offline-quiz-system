/**
 * ============================================================================
 * 文件路径：src/main.ts
 * 模块职责：应用引导主入口、全局 DOM 事件总线、移动端滑屏手势与键盘快捷键系统
 * ----------------------------------------------------------------------------
 * 架构说明：
 * 本入口严格隔离视图渲染与业务逻辑，负责：
 * 1. 引入全局设计系统样式（由 Vite 按构建目标自动拆分为独立 CSS 或内联进单文件）。
 * 2. 挂载自动保存状态回调及页面隐藏/退出前的兜底刷盘监听（visibilitychange / pagehide）。
 * 3. 启动期双源校准用户进度（localStorage 与 IndexedDB 镜像取最新）并恢复题库。
 * 4. 统一绑定桌面与移动端全部交互控件、防抖检索、手势滑动与高效率全键盘快捷键。
 * ============================================================================
 */

import './styles/main.css';

import { Controller } from './core/controller';
import { normalizeQuestions } from './core/normalizer';
import { store } from './core/store';
import { StorageService } from './services/storage';
import type {
  ExamAllocMode,
  FontSizeLevel,
  SearchScopeKey,
  SessionMode,
  StatusFilter,
  StudyViewMode,
  ThemeMode
} from './types/quiz';
import { FeedbackUI } from './ui/feedback';
import { Renderer } from './ui/renderer';
import { debounce } from './utils/helpers';

/** 移动端左右滑屏切题灵敏度阈值 */
const SWIPE_THRESHOLD_X = 56;
const SWIPE_MAX_VERTICAL_DRIFT = 46;

/**
 * 绑定所有用户界面交互事件（高频列表全部采用事件委托）
 */
function bindAllEvents(): void {
  const jsonInput = document.getElementById('jsonFileInput') as HTMLInputElement | null;
  const progressInput = document.getElementById('progressFileInput') as HTMLInputElement | null;

  // 1. JSON 题库导入（纯净内嵌锁定版下对应节点已被移除，此处做空安全判断）
  const triggerJsonPicker = (): void => {
    if (!jsonInput || store.isEmbeddedLocked) return;
    jsonInput.value = '';
    jsonInput.click();
  };
  document.getElementById('btnImportTop')?.addEventListener('click', triggerJsonPicker);
  document.getElementById('btnWelcomeImport')?.addEventListener('click', triggerJsonPicker);
  jsonInput?.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    void Controller.importQuestionFiles(target.files);
  });

  // 拖拽导入 JSON 文件支持
  const dropZone = document.getElementById('dropZone');
  if (dropZone && !store.isEmbeddedLocked) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('dragover');
    });
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      void Controller.importQuestionFiles(e.dataTransfer?.files ?? null);
    });
  }

  // 2. 顶部与设置入口按钮
  document.getElementById('btnPackTop')?.addEventListener('click', () => {
    void Controller.packStandaloneHtml();
  });
  document.getElementById('btnSettingsTop')?.addEventListener('click', () => {
    FeedbackUI.openModal('settingsModal');
  });
  document.getElementById('btnShowShortcuts')?.addEventListener('click', () => {
    FeedbackUI.openModal('shortcutsModal');
  });

  // 3. 主会话模式切换（顺序 / 随机 / 模拟考试）
  Renderer.getEl('modeTabs')?.addEventListener('click', (e) => {
    const tab = (e.target as HTMLElement | null)?.closest<HTMLElement>('.seg-tab');
    const mode = tab?.dataset.mode as SessionMode | undefined;
    if (mode) {
      void Controller.switchSessionMode(mode);
    }
  });

  // 4. 做题模式 ↔ 背题模式独立自由切换（不改变当前显示题目）
  Renderer.getEl('viewModeToggle')?.addEventListener('click', (e) => {
    const tab = (e.target as HTMLElement | null)?.closest<HTMLElement>('.seg-tab');
    const view = tab?.dataset.view as StudyViewMode | undefined;
    if (view) {
      Controller.switchViewMode(view);
    }
  });
  document.getElementById('btnToggleViewMobile')?.addEventListener('click', () => {
    Controller.toggleViewMode();
  });

  // 5. 工具栏快捷控制：答对自动下一题开关、快速循环字号、快速循环主题
  Renderer.getEl<HTMLInputElement>('quickAutoNextToggle')?.addEventListener('change', (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    store.settings.autoNextOnCorrect = checked;
    store.persistSettings();
    Renderer.applyVisualPreferences();
    FeedbackUI.toast(
      checked ? '✅ 已开启：答对自动跳转下一题' : '⏸️ 已关闭：答对停留在当前题',
      'info',
      1600
    );
  });

  document.getElementById('btnQuickFont')?.addEventListener('click', () => {
    const order: readonly FontSizeLevel[] = ['sm', 'md', 'lg', 'xl'];
    const labels: Record<FontSizeLevel, string> = {
      sm: '紧凑小号',
      md: '标准中号',
      lg: '舒适大号',
      xl: '超大字号'
    };
    const next = order[(order.indexOf(store.settings.fontSize) + 1) % order.length];
    store.settings.fontSize = next;
    store.persistSettings();
    Renderer.applyVisualPreferences();
    FeedbackUI.toast(`字号已切换为：${labels[next]}`, 'info', 1300);
  });

  document.getElementById('btnQuickTheme')?.addEventListener('click', () => {
    const order: readonly ThemeMode[] = ['light', 'sepia', 'dark'];
    const labels: Record<ThemeMode, string> = {
      light: '☀️ 明亮商务',
      sepia: '📜 羊皮护眼',
      dark: '🌙 暗夜深色'
    };
    const next = order[(order.indexOf(store.settings.theme) + 1) % order.length];
    store.settings.theme = next;
    store.persistSettings();
    Renderer.applyVisualPreferences();
    FeedbackUI.toast(`主题已切换为：${labels[next]}`, 'info', 1300);
  });

  // 6. 左侧多维筛选（题型 / 工种分类 / 状态 / 搜索 / 自由多选搜索范围）
  Renderer.getEl('typeFilterGroup')?.addEventListener('click', (e) => {
    const pill = (e.target as HTMLElement | null)?.closest<HTMLElement>('.pill');
    if (pill?.dataset.qtype) {
      Controller.updateFilter({ qtype: pill.dataset.qtype });
    }
  });

  Renderer.getEl<HTMLSelectElement>('gzFilterSelect')?.addEventListener('change', (e) => {
    Controller.updateFilter({ gz: (e.target as HTMLSelectElement).value });
  });

  Renderer.getEl('statusFilterGroup')?.addEventListener('click', (e) => {
    const pill = (e.target as HTMLElement | null)?.closest<HTMLElement>('.pill');
    if (pill?.dataset.status) {
      Controller.updateFilter({ status: pill.dataset.status as StatusFilter });
    }
  });

  const debouncedSearch = debounce((val: string) => {
    Controller.updateFilter({ keyword: val.trim() });
  }, 200);

  const searchInput = Renderer.getEl<HTMLInputElement>('searchInput');
  searchInput?.addEventListener('input', (e) => {
    const val = (e.target as HTMLInputElement).value;
    Renderer.getEl('btnClearSearch')?.classList.toggle('hidden', val.length === 0);
    debouncedSearch(val);
  });

  document.getElementById('btnClearSearch')?.addEventListener('click', () => {
    debouncedSearch.cancel();
    if (searchInput) {
      searchInput.value = '';
      searchInput.focus();
    }
    Controller.updateFilter({ keyword: '' });
  });

  // 自由选择搜索哪些部分（题干/选项/官方解析/AI解析/笔记）
  Renderer.getEl('searchScopeGroup')?.addEventListener('change', (e) => {
    const changedInput = e.target as HTMLInputElement;
    if (changedInput.type !== 'checkbox') return;

    const group = Renderer.getEl('searchScopeGroup');
    if (!group) return;
    const checkedValues: SearchScopeKey[] = [];
    group.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked').forEach((box) => {
      checkedValues.push(box.value as SearchScopeKey);
    });

    // 强健性兜底：防止用户取消全部勾选导致搜索完全失效
    if (checkedValues.length === 0) {
      changedInput.checked = true;
      FeedbackUI.toast('请至少保留勾选一个搜索范围', 'warning', 1800);
      return;
    }

    Controller.updateFilter({ searchScopes: checkedValues });
  });

  document.getElementById('btnResetFilters')?.addEventListener('click', () => {
    Controller.resetAllFilters();
  });

  // 7. 答题卡点击委托与快速输入题号跳转
  Renderer.getEl('cardGrid')?.addEventListener('click', (e) => {
    const cell = (e.target as HTMLElement | null)?.closest<HTMLElement>('.q-cell');
    if (!cell?.dataset.idx) return;
    const idx = parseInt(cell.dataset.idx, 10);
    if (!Number.isNaN(idx)) {
      Controller.jumpTo(idx);
      FeedbackUI.closeMobileDrawer();
    }
  });

  const executeManualJump = (): void => {
    const jumpInput = Renderer.getEl<HTMLInputElement>('jumpInput');
    if (!jumpInput) return;
    const targetNum = parseInt(jumpInput.value, 10);
    if (Number.isNaN(targetNum) || targetNum < 1 || targetNum > store.filteredQuestions.length) {
      FeedbackUI.toast(`请输入 1 ~ ${store.filteredQuestions.length} 之间的有效题号`, 'warning');
      return;
    }
    Controller.jumpTo(targetNum - 1);
    jumpInput.value = '';
    FeedbackUI.closeMobileDrawer();
  };
  document.getElementById('btnJumpGo')?.addEventListener('click', executeManualJump);
  Renderer.getEl<HTMLInputElement>('jumpInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') executeManualJump();
  });

  // 8. 选项卡片点击事件委托
  Renderer.getEl('optionsList')?.addEventListener('click', (e) => {
    const card = (e.target as HTMLElement | null)?.closest<HTMLElement>('.option-card');
    if (card?.dataset.optKey) {
      Controller.handleOptionSelect(card.dataset.optKey);
    }
  });

  // 9. 题目控制栏、上下题导航与移动端抽屉
  document.getElementById('btnConfirmMulti')?.addEventListener('click', () => Controller.confirmMultiChoice());
  document.getElementById('btnCancelAutoJump')?.addEventListener('click', () => Controller.cancelAutoJump());
  document.getElementById('btnRedoSingle')?.addEventListener('click', () => Controller.redoCurrentQuestion());
  document.getElementById('btnToggleFav')?.addEventListener('click', () => Controller.toggleFavorite());
  document.getElementById('btnToggleNote')?.addEventListener('click', () => Controller.toggleNoteEditor());
  document.getElementById('btnEditNoteInline')?.addEventListener('click', () => Controller.toggleNoteEditor(true));
  document.getElementById('btnSaveNote')?.addEventListener('click', () => Controller.saveCurrentNote());
  document.getElementById('btnCancelNote')?.addEventListener('click', () => {
    Renderer.getEl('noteEditorWrap')?.classList.add('hidden');
  });

  const goPrev = (): void => Controller.jumpTo(store.currentIndex - 1);
  const goNext = (): void => Controller.jumpTo(store.currentIndex + 1);
  document.getElementById('btnPrevDesktop')?.addEventListener('click', goPrev);
  document.getElementById('btnNextDesktop')?.addEventListener('click', goNext);
  document.getElementById('btnPrevMobile')?.addEventListener('click', goPrev);
  document.getElementById('btnNextMobile')?.addEventListener('click', goNext);

  document.getElementById('btnOpenDrawerMobile')?.addEventListener('click', () => FeedbackUI.openMobileDrawer());
  document.getElementById('btnCloseDrawer')?.addEventListener('click', () => FeedbackUI.closeMobileDrawer());
  document.getElementById('drawerBackdrop')?.addEventListener('click', () => FeedbackUI.closeMobileDrawer());

  // 10. 模拟考试组卷弹窗与考试操作
  Renderer.getEl<HTMLSelectElement>('examScopeSelect')?.addEventListener('change', () => {
    Controller.refreshExamAllocForScope();
  });

  Renderer.getEl('examAllocModeTabs')?.addEventListener('click', (e) => {
    const tab = (e.target as HTMLElement | null)?.closest<HTMLElement>('.seg-tab');
    const alloc = tab?.dataset.alloc as ExamAllocMode | undefined;
    if (alloc) Controller.setExamAllocMode(alloc);
  });

  Renderer.getEl<HTMLInputElement>('examTotalCountInput')?.addEventListener('input', () => {
    const pool = Controller.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.updateExamAllocSummary(pool);
  });

  // 多题型勾选与数量/比例输入框事件委托
  const allocList = Renderer.getEl('examTypeAllocList');
  allocList?.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    if (!target.classList.contains('exam-type-check')) return;
    const qtype = target.dataset.qtype;
    if (!qtype) return;
    // 同步控制同行数字输入框的禁用态
    const row = target.closest('.exam-alloc-row');
    const numInput = row?.querySelector<HTMLInputElement>('.exam-alloc-input');
    if (numInput) numInput.disabled = !target.checked;
    Controller.updateExamTypeRule(qtype, { enabled: target.checked });
  });

  allocList?.addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement;
    if (!target.classList.contains('exam-alloc-input')) return;
    const qtype = target.dataset.qtype;
    if (!qtype) return;
    Controller.updateExamTypeRule(qtype, { value: Number(target.value) });
  });

  document.getElementById('btnStartExamConfirm')?.addEventListener('click', () => Controller.startMockExam());
  document.getElementById('btnSubmitExam')?.addEventListener('click', () => {
    void Controller.submitMockExam(false);
  });
  document.getElementById('btnShowReport')?.addEventListener('click', () => FeedbackUI.openModal('examReportModal'));
  document.getElementById('btnExitExam')?.addEventListener('click', () => {
    void Controller.switchSessionMode('seq');
  });
  document.getElementById('btnReviewExamWrong')?.addEventListener('click', () => Controller.reviewExamWrongOnly());

  // 11. 系统设置弹窗实时生效与持久化
  const bindSetting = (
    id: string,
    handler: (el: HTMLInputElement | HTMLSelectElement) => void,
    rerenderQuestion = false
  ): void => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return;
    el.addEventListener('change', () => {
      handler(el);
      store.persistSettings();
      Renderer.applyVisualPreferences();
      if (rerenderQuestion && store.allQuestions.length > 0) {
        store.currentOptionView = [];
        store.currentOptionViewQid = null;
        Renderer.renderQuestion();
      }
    });
  };

  bindSetting('setAutoNext', (el) => {
    store.settings.autoNextOnCorrect = (el as HTMLInputElement).checked;
  });
  bindSetting('setAutoNextDelay', (el) => {
    store.settings.autoNextDelay = Number(el.value) || 800;
  });
  bindSetting('setAutoRemoveWrong', (el) => {
    store.settings.autoRemoveWrong = (el as HTMLInputElement).checked;
  });
  bindSetting(
    'setShuffleOptions',
    (el) => {
      store.settings.shuffleOptions = (el as HTMLInputElement).checked;
    },
    true
  );
  bindSetting('setTheme', (el) => {
    store.settings.theme = el.value as ThemeMode;
  });
  bindSetting('setFontSize', (el) => {
    store.settings.fontSize = el.value as FontSizeLevel;
  });

  // 设置弹窗数据工具按钮
  document.getElementById('btnPackModal')?.addEventListener('click', () => {
    void Controller.packStandaloneHtml();
  });
  document.getElementById('btnExportWrongTxt')?.addEventListener('click', () => Controller.exportWrongBookTxt());
  document.getElementById('btnExportProgress')?.addEventListener('click', () => Controller.exportProgress());
  document.getElementById('btnImportProgress')?.addEventListener('click', () => {
    if (!progressInput) return;
    progressInput.value = '';
    progressInput.click();
  });
  progressInput?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    void Controller.importProgressFile(file);
  });
  document.getElementById('btnResetRecords')?.addEventListener('click', () => {
    void Controller.resetPracticeRecords();
  });
  document.getElementById('btnClearBank')?.addEventListener('click', () => {
    void Controller.clearLocalBank();
  });

  // 12. 通用模态框关闭与异步确认弹窗按钮
  document.querySelectorAll<HTMLElement>('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.closeModal;
      if (targetId) FeedbackUI.closeModal(targetId);
    });
  });

  document.querySelectorAll<HTMLElement>('.modal-overlay').forEach((overlay) => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        FeedbackUI.closeModal(overlay.id);
      }
    });
  });

  document.getElementById('btnConfirmOk')?.addEventListener('click', () => FeedbackUI.resolveConfirm(true));
  document.getElementById('btnConfirmCancel')?.addEventListener('click', () => FeedbackUI.resolveConfirm(false));
  document.getElementById('btnConfirmCloseX')?.addEventListener('click', () => FeedbackUI.resolveConfirm(false));
}

/**
 * 绑定移动端答题卡片左右滑屏切题手势（带垂直防误触判断）
 */
function bindSwipeGestures(): void {
  const workspace = document.getElementById('workspaceCard');
  if (!workspace) return;

  let startX = 0;
  let startY = 0;
  let tracking = false;

  workspace.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      tracking = true;
    },
    { passive: true }
  );

  workspace.addEventListener(
    'touchend',
    (e) => {
      if (!tracking || e.changedTouches.length !== 1) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;

      // 仅当水平滑动超过阈值且垂直漂移极小时触发切题，绝不干扰正常上下滑动阅读解析
      if (Math.abs(dx) >= SWIPE_THRESHOLD_X && Math.abs(dy) <= SWIPE_MAX_VERTICAL_DRIFT) {
        if (dx < 0) {
          Controller.jumpTo(store.currentIndex + 1);
        } else {
          Controller.jumpTo(store.currentIndex - 1);
        }
      }
    },
    { passive: true }
  );
}

/**
 * 绑定桌面端高效全键盘快捷键
 */
function bindKeyboardShortcuts(): void {
  document.addEventListener('keydown', (e) => {
    // 组合键（如 Ctrl+C 复制题目、Ctrl+F 浏览器查找）直接放行，避免劫持原生体验
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === 'Escape') {
      FeedbackUI.closeAllModals();
      FeedbackUI.closeMobileDrawer();
      Renderer.getEl('noteEditorWrap')?.classList.add('hidden');
      return;
    }

    if (FeedbackUI.isAnyModalOpen()) return;
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;

    const q = store.getCurrentQuestion();
    if (!q) return;

    const keyUpper = e.key.toUpperCase();

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      Controller.jumpTo(store.currentIndex - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      Controller.jumpTo(store.currentIndex + 1);
    } else if (keyUpper === 'B') {
      e.preventDefault();
      Controller.toggleViewMode();
    } else if (keyUpper === 'S') {
      e.preventDefault();
      Controller.toggleFavorite();
    } else if (keyUpper === 'M') {
      e.preventDefault();
      Controller.toggleNoteEditor(true);
    } else if (e.key === 'Enter' && q.isMulti && store.viewMode === 'practice' && store.sessionMode !== 'exam') {
      const multiWrap = Renderer.getEl('multiActionWrap');
      if (multiWrap && !multiWrap.classList.contains('hidden')) {
        e.preventDefault();
        Controller.confirmMultiChoice();
      }
    } else if (q.isJudge) {
      if (['1', 'A', 'Y'].includes(keyUpper) && q.options[0]) {
        Controller.handleOptionSelect(q.options[0].key);
      } else if (['2', 'B', 'N'].includes(keyUpper) && q.options[1]) {
        Controller.handleOptionSelect(q.options[1].key);
      }
    } else {
      // 结合当前视觉顺序数组做映射，确保开启「选项乱序」时按键与屏幕字母完全一致
      const viewOpts =
        store.currentOptionViewQid === q.id && store.currentOptionView.length > 0
          ? store.currentOptionView
          : q.options.map((o) => ({ ...o, displayBadge: o.badge }));

      if (['A', 'B', 'C', 'D', 'E', 'F'].includes(keyUpper)) {
        const matched = viewOpts.find((o) => o.displayBadge === keyUpper);
        if (matched) Controller.handleOptionSelect(matched.key);
      } else if (['1', '2', '3', '4', '5', '6'].includes(keyUpper)) {
        const idx = Number(keyUpper) - 1;
        if (viewOpts[idx]) Controller.handleOptionSelect(viewOpts[idx].key);
      }
    }
  });
}

/**
 * 挂载页面生命周期自动保存兜底钩子（切后台 / 刷新 / 关页前强制刷盘）
 */
function bindLifecyclePersistenceHooks(): void {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      store.flushPendingSave();
    }
  });
  window.addEventListener('pagehide', () => store.flushPendingSave());
  window.addEventListener('beforeunload', () => store.flushPendingSave());
}

/**
 * 应用异步引导启动流程
 */
async function bootstrap(): Promise<void> {
  Renderer.initDomCache();
  // 纯净独立版运行期物理移除导入与打包 UI 节点
  Renderer.enforceEmbeddedLockUI();

  // 关联自动保存指示器
  store.setSaveStatusListener((status, label) => {
    FeedbackUI.updateSaveIndicator(status, label);
  });

  Renderer.applyVisualPreferences();
  bindAllEvents();
  bindSwipeGestures();
  bindKeyboardShortcuts();
  bindLifecyclePersistenceHooks();

  // 双端校验恢复最新的用户进度（localStorage 与 IndexedDB 镜像时间戳比对）
  const latestUserState = await StorageService.loadLatestUserState();
  store.userState = latestUserState;
  store.syncSetsFromUserState();

  // 加载题库：优先内嵌题库 -> 其次本地 IndexedDB / localStorage 缓存
  if (Array.isArray(window.__EMBEDDED_QUESTIONS__) && window.__EMBEDDED_QUESTIONS__.length > 0) {
    store.allQuestions = normalizeQuestions(window.__EMBEDDED_QUESTIONS__);
    Renderer.renderWorkspaceVisibility(true);
    Renderer.renderDynamicFilters();
    Renderer.renderStats();
    Controller.rebuildFilteredList({ restoreLastSeq: true });
    return;
  }

  const cachedRawBank = await StorageService.loadBank();
  if (cachedRawBank && cachedRawBank.length > 0) {
    store.allQuestions = normalizeQuestions(cachedRawBank);
    Renderer.renderWorkspaceVisibility(true);
    Renderer.renderDynamicFilters();
    Renderer.renderStats();
    Controller.rebuildFilteredList({ restoreLastSeq: true });
  } else {
    Renderer.renderWorkspaceVisibility(false);
  }
}

// 启动应用
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void bootstrap();
  });
} else {
  void bootstrap();
}

