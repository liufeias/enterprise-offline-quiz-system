/**
 * ============================================================================
 * 文件路径：src/ui/renderer.ts
 * 模块职责：高性能增量 DOM 渲染引擎（全矢量 SVG 图标 + 精准检索高亮 + 组卷配额）
 * ----------------------------------------------------------------------------
 * 核心优化与视觉规范：
 * 1. 全站动态生成的图标均由 src/ui/icons.ts 统一提供线性 SVG，彻底移除 Emoji。
 * 2. 按钮内部采用 <span class="btn-label-desktop"> 包装文案，桌面端展示「图标+文案」，
 *    手机端通过响应式样式自动收敛为精致单行图标键，绝不换行挤压题干阅读区。
 * 3. 答题卡使用 DocumentFragment 批量挂载 + 切题/作答 O(1) 单节点增量更新。
 * 4. 搜索高亮严格受限于用户勾选的「搜索范围」（searchScopes），所搜即所亮。
 * ============================================================================
 */

import { store } from '../core/store';
import type {
  ExamSourceScope,
  NormalizedQuestion,
  OptionViewItem,
  SearchScopeKey,
  ThemeMode
} from '../types/quiz';
import {
  allocateByRatio,
  escapeHtml,
  formatDuration,
  highlightText,
  shuffle
} from '../utils/helpers';
import { renderIcon, type IconName } from './icons';

/** 模拟考试成绩报告统计入参 */
export interface ExamReportData {
  score: number;
  passed: boolean;
  passScore: number;
  totalCorrect: number;
  totalQuestions: number;
  usedSeconds: number;
  byType: ReadonlyMap<string, { total: number; correct: number }>;
}

/**
 * 统一判定某选项逻辑键是否匹配给定答案字符串
 */
export function isOptionMatched(q: NormalizedQuestion, optKey: string, ansStr: string): boolean {
  if (!ansStr) return false;
  if (q.isJudge) return ansStr === optKey;
  if (q.isMulti) return ansStr.includes(optKey);
  return ansStr === optKey;
}

class QuizRenderer {
  private dom: Record<string, HTMLElement | null> = {};

  /**
   * 一次性缓存全部高频访问的 DOM 引用
   */
  public initDomCache(): void {
    const ids = [
      'bankCountBadge',
      'topbarProgressFill',
      'btnImportTop',
      'btnPackTop',
      'quickThemeIcon',
      'welcomeView',
      'mainView',
      'mobileDock',
      'statProgress',
      'statAccuracy',
      'statWrong',
      'statFavNote',
      'progressBarFill',
      'filterSection',
      'typeFilterGroup',
      'gzFilterSelect',
      'statusFilterGroup',
      'searchInput',
      'btnClearSearch',
      'searchScopeGroup',
      'filteredCountLabel',
      'jumpInput',
      'cardGrid',
      'modeTabs',
      'viewModeToggle',
      'quickAutoNextToggle',
      'examBanner',
      'examStatusText',
      'examTimerBadge',
      'btnSubmitExam',
      'btnShowReport',
      'emptyState',
      'questionContainer',
      'qTypeTag',
      'qGzTag',
      'qPosText',
      'qIdText',
      'qStreakTag',
      'btnRedoSingle',
      'btnToggleNote',
      'btnToggleFav',
      'qStem',
      'qStemImg',
      'optionsList',
      'multiActionWrap',
      'autoJumpBar',
      'autoJumpText',
      'noteEditorWrap',
      'noteTextarea',
      'answerSection',
      'ansCorrectText',
      'ansUserWrap',
      'ansUserText',
      'ansOrigHint',
      'officialAnalysisCard',
      'officialAnalysisBody',
      'aiAnalysisCard',
      'aiAnalysisBody',
      'savedNoteCard',
      'savedNoteBody',
      'btnPrevDesktop',
      'btnNextDesktop',
      'btnPrevMobile',
      'btnNextMobile',
      'btnToggleViewMobile',
      'mobilePosBadge',
      'examScopeSelect',
      'examAllocModeTabs',
      'examTotalCountRow',
      'examTotalCountInput',
      'examAllocColLabel',
      'examTypeAllocList',
      'examAllocSummary',
      'examReportBody'
    ];
    ids.forEach((id) => {
      this.dom[id] = document.getElementById(id);
    });
  }

  /**
   * 类型安全的缓存节点获取器
   */
  public getEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
    if (!(id in this.dom)) {
      this.dom[id] = document.getElementById(id);
    }
    return this.dom[id] as T | null;
  }

  /**
   * 运行期防御：若当前为带题库纯净独立版，物理清除所有受限入口 DOM
   */
  public enforceEmbeddedLockUI(): void {
    if (!store.isEmbeddedLocked) return;
    document.querySelectorAll('[data-hide-when-embedded="true"]').forEach((node) => {
      node.remove();
    });
  }

  /**
   * 将当前偏好设置同步到页面根属性、顶栏主题图标与设置弹窗控件
   */
  public applyVisualPreferences(): void {
    const {
      theme,
      fontSize,
      autoNextOnCorrect,
      autoNextDelay,
      autoRemoveWrong,
      shuffleOptions,
      searchScopes
    } = store.settings;

    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-font', fontSize);

    // 同步浏览器状态栏颜色与当前主题完全贴合
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      const colorMap: Record<ThemeMode, string> = {
        light: '#ffffff',
        sepia: '#faf6ec',
        dark: '#131a29'
      };
      metaTheme.setAttribute('content', colorMap[theme]);
    }

    // 同步顶栏主题切换按钮的矢量图标
    const themeIconSlot = this.getEl('quickThemeIcon');
    if (themeIconSlot) {
      const iconMap: Record<ThemeMode, IconName> = {
        light: 'sun',
        sepia: 'eye',
        dark: 'moon'
      };
      themeIconSlot.innerHTML = renderIcon(iconMap[theme], 'icon-svg');
    }

    const quickAutoNext = this.getEl<HTMLInputElement>('quickAutoNextToggle');
    if (quickAutoNext) quickAutoNext.checked = autoNextOnCorrect;

    const setCheck = (id: string, val: boolean): void => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.checked = val;
    };
    const setVal = (id: string, val: string | number): void => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (el) el.value = String(val);
    };

    setCheck('setAutoNext', autoNextOnCorrect);
    setVal('setAutoNextDelay', autoNextDelay);
    setCheck('setAutoRemoveWrong', autoRemoveWrong);
    setCheck('setShuffleOptions', shuffleOptions);
    setVal('setTheme', theme);
    setVal('setFontSize', fontSize);

    // 同步搜索范围复选框状态
    const scopeGroup = this.getEl('searchScopeGroup');
    if (scopeGroup) {
      const scopeSet = new Set<SearchScopeKey>(searchScopes);
      scopeGroup.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((input) => {
        input.checked = scopeSet.has(input.value as SearchScopeKey);
      });
    }
  }

  /**
   * 切换空题库引导页与主工作台可见性
   */
  public renderWorkspaceVisibility(hasBank: boolean): void {
    const welcome = this.getEl('welcomeView');
    const main = this.getEl('mainView');
    const mobileDock = this.getEl('mobileDock');
    const badge = this.getEl('bankCountBadge');
    const packTop = this.getEl<HTMLButtonElement>('btnPackTop');

    if (hasBank) {
      welcome?.classList.add('hidden');
      main?.classList.remove('hidden');
      mobileDock?.classList.remove('hidden');
      if (badge) badge.textContent = `${store.allQuestions.length} 题`;
      if (packTop) packTop.disabled = false;
    } else {
      welcome?.classList.remove('hidden');
      main?.classList.add('hidden');
      mobileDock?.classList.add('hidden');
      if (badge) badge.textContent = '未加载';
      if (packTop) packTop.disabled = true;
    }
  }

  /**
   * 渲染左侧统计指标卡与顶部极细进度条
   */
  public renderStats(): void {
    const total = store.allQuestions.length;
    const recordIds = Object.keys(store.userState.records);
    const answered = recordIds.length;
    let rightCount = 0;

    for (let i = 0; i < recordIds.length; i++) {
      if (store.userState.records[recordIds[i]]?.isCorrect) {
        rightCount++;
      }
    }

    const accuracy = answered > 0 ? Math.round((rightCount / answered) * 100) : 0;
    const pct = total > 0 ? Math.min(100, Math.round((answered / total) * 100)) : 0;
    const noteCount = Object.values(store.userState.notes).filter((v) => v.trim().length > 0).length;

    const setTxt = (id: string, text: string): void => {
      const el = this.getEl(id);
      if (el) el.textContent = text;
    };

    setTxt('statProgress', `${answered} / ${total}`);
    setTxt('statAccuracy', `${accuracy}%`);
    setTxt('statWrong', String(store.wrongSet.size));
    setTxt('statFavNote', `${store.favSet.size} / ${noteCount}`);

    const fill = this.getEl('progressBarFill');
    if (fill) fill.style.width = `${pct}%`;
    const topFill = this.getEl('topbarProgressFill');
    if (topFill) topFill.style.width = `${pct}%`;
  }

  /**
   * 动态刷新题型胶囊、工种分类下拉框、状态胶囊与搜索清空按钮
   */
  public renderDynamicFilters(): void {
    const typeCounts = store.getQuestionTypeCounts();
    const gzCounts = store.getGzCounts();

    const typeGroup = this.getEl('typeFilterGroup');
    if (typeGroup) {
      if (typeCounts.size <= 1) {
        typeGroup.classList.add('hidden');
        store.filters.qtype = 'all';
      } else {
        typeGroup.classList.remove('hidden');
        let html = `<span class="pill ${store.filters.qtype === 'all' ? 'active' : ''}" data-qtype="all">全部(${store.allQuestions.length})</span>`;
        typeCounts.forEach((count, qtype) => {
          const active = store.filters.qtype === qtype ? 'active' : '';
          html += `<span class="pill ${active}" data-qtype="${escapeHtml(qtype)}">${escapeHtml(qtype)}(${count})</span>`;
        });
        typeGroup.innerHTML = html;
      }
    }

    const gzSelect = this.getEl<HTMLSelectElement>('gzFilterSelect');
    if (gzSelect) {
      if (gzCounts.size <= 1) {
        gzSelect.classList.add('hidden');
        store.filters.gz = 'all';
      } else {
        gzSelect.classList.remove('hidden');
        let html = `<option value="all">全部分类（${store.allQuestions.length} 题）</option>`;
        gzCounts.forEach((count, gz) => {
          const selected = store.filters.gz === gz ? 'selected' : '';
          html += `<option value="${escapeHtml(gz)}" ${selected}>${escapeHtml(gz)}（${count} 题）</option>`;
        });
        gzSelect.innerHTML = html;
      }
    }

    const statusGroup = this.getEl('statusFilterGroup');
    if (statusGroup) {
      statusGroup.querySelectorAll<HTMLElement>('.pill').forEach((pill) => {
        pill.classList.toggle('active', pill.dataset.status === store.filters.status);
      });
    }

    const clearBtn = this.getEl('btnClearSearch');
    if (clearBtn) {
      clearBtn.classList.toggle('hidden', store.filters.keyword.length === 0);
    }
  }

  /**
   * 同步主模式标签（顺序/随机/模拟考）与独立视图标签（做题/背题）
   */
  public renderModeAndViewTabs(): void {
    const modeTabs = this.getEl('modeTabs');
    if (modeTabs) {
      modeTabs.querySelectorAll<HTMLElement>('.seg-tab').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.mode === store.sessionMode);
      });
    }

    const viewToggle = this.getEl('viewModeToggle');
    if (viewToggle) {
      viewToggle.querySelectorAll<HTMLElement>('.seg-tab').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.view === store.viewMode);
      });
    }

    // 同步移动端底部操控坞的「背题 / 做题」切换键（采用矢量 SVG）
    const mobileViewBtn = this.getEl('btnToggleViewMobile');
    if (mobileViewBtn) {
      const isRecite = store.viewMode === 'recite';
      mobileViewBtn.innerHTML = isRecite
        ? `${renderIcon('editPen', 'icon-svg icon-sm')}<span>做题</span>`
        : `${renderIcon('bookOpen', 'icon-svg icon-sm')}<span>背题</span>`;
      mobileViewBtn.classList.toggle('btn-primary', isRecite);
    }

    const filterSection = this.getEl('filterSection');
    if (filterSection) {
      filterSection.classList.toggle('hidden', store.sessionMode === 'exam');
    }
  }

  /**
   * 计算答题卡单个题号格子的 CSS 类名
   */
  private buildCardCellClass(q: NormalizedQuestion, idx: number): string {
    let cls = 'q-cell';
    if (idx === store.currentIndex) cls += ' current';
    if (store.favSet.has(q.id)) cls += ' fav';
    if ((store.userState.notes[q.id] || '').trim().length > 0) cls += ' has-note';

    if (store.sessionMode === 'exam') {
      if (!store.exam.submitted) {
        if (store.exam.answers[q.id]) cls += ' exam-done';
      } else {
        const isRight = (store.exam.answers[q.id] || '') === q.answer;
        cls += isRight ? ' correct' : ' wrong';
      }
    } else {
      const rec = store.userState.records[q.id];
      if (rec) {
        cls += rec.isCorrect ? ' correct' : ' wrong';
      }
    }
    return cls;
  }

  /**
   * 全量构建答题卡（DocumentFragment 批量挂载）
   */
  public renderCardGridFull(): void {
    const grid = this.getEl('cardGrid');
    const countLabel = this.getEl('filteredCountLabel');
    const jumpInput = this.getEl<HTMLInputElement>('jumpInput');
    if (!grid) return;

    const list = store.filteredQuestions;
    if (countLabel) countLabel.textContent = `共 ${list.length} 题`;
    if (jumpInput) jumpInput.max = String(Math.max(1, list.length));

    const frag = document.createDocumentFragment();
    for (let i = 0; i < list.length; i++) {
      const cell = document.createElement('div');
      cell.className = this.buildCardCellClass(list[i], i);
      cell.dataset.idx = String(i);
      cell.textContent = String(i + 1);
      frag.appendChild(cell);
    }
    grid.innerHTML = '';
    grid.appendChild(frag);
  }

  /**
   * O(1) 增量刷新指定题号格子
   */
  public updateCardCell(idx: number, scrollIntoView = false): void {
    const grid = this.getEl('cardGrid');
    const q = store.filteredQuestions[idx];
    if (!grid || !q) return;
    const cell = grid.children[idx] as HTMLElement | undefined;
    if (!cell) return;

    cell.className = this.buildCardCellClass(q, idx);
    if (scrollIntoView) {
      cell.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  /**
   * 渲染当前题目工作台（紧凑单行头部 + 矢量 SVG + 字段级搜索高亮）
   */
  public renderQuestion(): void {
    const list = store.filteredQuestions;
    const qContainer = this.getEl('questionContainer');
    const emptyState = this.getEl('emptyState');
    const mobileBadge = this.getEl('mobilePosBadge');

    if (list.length === 0) {
      qContainer?.classList.add('hidden');
      emptyState?.classList.remove('hidden');
      if (mobileBadge) mobileBadge.textContent = '0/0';
      return;
    }

    qContainer?.classList.remove('hidden');
    emptyState?.classList.add('hidden');

    const q = list[store.currentIndex];
    const kw = store.filters.keyword;
    const scopeSet = new Set<SearchScopeKey>(store.filters.searchScopes);

    // 1. 头部精简徽章与连对标签
    const posStr = `${store.currentIndex + 1} / ${list.length}`;
    const qPosText = this.getEl('qPosText');
    if (qPosText) qPosText.textContent = posStr;
    if (mobileBadge) mobileBadge.textContent = `${store.currentIndex + 1}/${list.length}`;

    const qIdText = this.getEl('qIdText');
    if (qIdText) qIdText.textContent = `#${q.id}`;

    const qGzTag = this.getEl('qGzTag');
    if (qGzTag) qGzTag.textContent = q.gz;

    const qTypeTag = this.getEl('qTypeTag');
    if (qTypeTag) {
      qTypeTag.textContent = q.qtype;
      qTypeTag.className = `tag ${q.isJudge ? 'tag-judge' : q.isMulti ? 'tag-multi' : 'tag-single'}`;
    }

    const streakTag = this.getEl('qStreakTag');
    if (streakTag) {
      const showStreak = store.sessionMode !== 'exam' && store.userState.currentStreak >= 2;
      streakTag.classList.toggle('hidden', !showStreak);
      if (showStreak) {
        streakTag.innerHTML = `${renderIcon('zap', 'icon-svg icon-xs')}<span>${store.userState.currentStreak}连对</span>`;
      }
    }

    // 2. 收藏与笔记按钮（采用统一矢量 SVG + 桌面端文案）
    const isFav = store.favSet.has(q.id);
    const favBtn = this.getEl('btnToggleFav');
    if (favBtn) {
      favBtn.innerHTML = `${renderIcon(isFav ? 'starFilled' : 'star', 'icon-svg icon-sm')}<span class="btn-label-desktop">${isFav ? '已收藏' : '收藏'}</span>`;
      favBtn.classList.toggle('fav-active', isFav);
    }

    const savedNote = (store.userState.notes[q.id] || '').trim();
    const noteBtn = this.getEl('btnToggleNote');
    if (noteBtn) {
      noteBtn.innerHTML = `${renderIcon('fileText', 'icon-svg icon-sm')}<span class="btn-label-desktop">${savedNote ? '已记笔记' : '笔记'}</span>`;
      noteBtn.classList.toggle('note-active', savedNote.length > 0);
    }

    // 3. 题干文本与配图
    const qStemEl = this.getEl('qStem');
    if (qStemEl) {
      const stemHtml = scopeSet.has('stem') ? highlightText(q.stem, kw) : escapeHtml(q.stem);
      qStemEl.innerHTML = `${store.currentIndex + 1}、${stemHtml}`;
    }

    const stemImg = this.getEl<HTMLImageElement>('qStemImg');
    if (stemImg) {
      if (q.stemImg) {
        stemImg.src = q.stemImg;
        stemImg.classList.remove('hidden');
      } else {
        stemImg.classList.add('hidden');
        stemImg.removeAttribute('src');
      }
    }

    // 4. 判定答案与解析展示状态
    let userAns = '';
    let showResult = false;
    let isLockedForInput = false;

    if (store.sessionMode === 'exam') {
      userAns = store.exam.answers[q.id] || '';
      showResult = store.exam.submitted;
      isLockedForInput = store.exam.submitted;
    } else if (store.viewMode === 'recite') {
      userAns = store.userState.records[q.id]?.userAns || '';
      showResult = true;
      isLockedForInput = true;
    } else {
      const rec = store.userState.records[q.id];
      if (rec) {
        userAns = rec.userAns;
        showResult = true;
        isLockedForInput = true;
      }
    }

    const redoBtn = this.getEl('btnRedoSingle');
    if (redoBtn) {
      const canRedo = store.sessionMode !== 'exam' && Boolean(store.userState.records[q.id]);
      redoBtn.classList.toggle('hidden', !canRedo);
    }

    // 5. 构建选项视觉视图
    const needShuffle =
      store.settings.shuffleOptions && !q.isJudge && store.viewMode !== 'recite';

    let displayOpts: OptionViewItem[];
    if (needShuffle) {
      if (store.currentOptionViewQid === q.id && store.currentOptionView.length === q.options.length) {
        displayOpts = store.currentOptionView;
      } else {
        const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
        displayOpts = shuffle(q.options).map((opt, idx) => ({
          ...opt,
          displayBadge: letters[idx] || opt.badge
        }));
        store.currentOptionView = displayOpts;
        store.currentOptionViewQid = q.id;
      }
    } else {
      displayOpts = q.options.map((opt) => ({
        ...opt,
        displayBadge: opt.badge
      }));
      store.currentOptionView = displayOpts;
      store.currentOptionViewQid = q.id;
    }

    // 6. 渲染选项卡片列表（判断题角标与右侧判题标记统一使用 SVG）
    const optionsList = this.getEl('optionsList');
    if (optionsList) {
      const optFrag = document.createDocumentFragment();
      const highlightOpt = scopeSet.has('options');

      displayOpts.forEach((opt) => {
        const card = document.createElement('div');
        let cls = 'option-card';
        if (isLockedForInput) cls += ' disabled';

        const isRightOpt = isOptionMatched(q, opt.key, q.answer);
        const isUserOpt = isOptionMatched(q, opt.key, userAns);
        let statusSvg = '';

        if (showResult) {
          if (isRightOpt) {
            cls += ' correct';
            statusSvg = renderIcon('check', 'icon-svg');
          } else if (isUserOpt) {
            cls += ' wrong';
            statusSvg = renderIcon('xMark', 'icon-svg');
          }
        } else if (q.isMulti) {
          if (store.multiTempSet.has(opt.key) || (store.sessionMode === 'exam' && isUserOpt)) {
            cls += ' selected';
          }
        } else if (store.sessionMode === 'exam' && isUserOpt) {
          cls += ' selected';
        }

        card.className = cls;
        card.dataset.optKey = opt.key;

        let badgeHtml = escapeHtml(opt.displayBadge);
        if (q.isJudge) {
          if (opt.key === '正确') badgeHtml = renderIcon('check', 'icon-svg icon-xs');
          else if (opt.key === '错误') badgeHtml = renderIcon('xMark', 'icon-svg icon-xs');
        }

        const textHtml = highlightOpt ? highlightText(opt.text, kw) : escapeHtml(opt.text);
        const imgHtml = opt.img
          ? `<img src="${escapeHtml(opt.img)}" class="q-image" alt="选项配图" />`
          : '';

        card.innerHTML = `
          <span class="opt-badge">${badgeHtml}</span>
          <div class="opt-content">
            <div>${textHtml}</div>
            ${imgHtml}
          </div>
          ${statusSvg ? `<span class="opt-status-icon">${statusSvg}</span>` : ''}
        `;
        optFrag.appendChild(card);
      });

      optionsList.innerHTML = '';
      optionsList.appendChild(optFrag);
    }

    // 7. 多选题提交按钮显隐
    const multiWrap = this.getEl('multiActionWrap');
    if (multiWrap) {
      const showMultiSubmit = q.isMulti && !showResult && store.sessionMode !== 'exam';
      multiWrap.classList.toggle('hidden', !showMultiSubmit);
    }

    this.getEl('noteEditorWrap')?.classList.add('hidden');

    // 8. 答案、解析与个人笔记展示区
    const answerSection = this.getEl('answerSection');
    if (answerSection) {
      const shouldShowAnswerArea = showResult || savedNote.length > 0;
      answerSection.classList.toggle('hidden', !shouldShowAnswerArea);

      const summaryEl = answerSection.querySelector<HTMLElement>('.answer-summary');
      if (summaryEl) summaryEl.classList.toggle('hidden', !showResult);

      if (showResult) {
        const ansCorrectEl = this.getEl('ansCorrectText');
        const ansOrigHint = this.getEl('ansOrigHint');
        if (needShuffle) {
          const visualRight = displayOpts
            .filter((o) => isOptionMatched(q, o.key, q.answer))
            .map((o) => o.displayBadge)
            .join('');
          const visualUser = displayOpts
            .filter((o) => isOptionMatched(q, o.key, userAns))
            .map((o) => o.displayBadge)
            .join('');
          if (ansCorrectEl) ansCorrectEl.textContent = visualRight || q.answer;
          if (ansOrigHint) {
            ansOrigHint.textContent = `选项已乱序，原标准答案为 ${q.answer}`;
            ansOrigHint.classList.remove('hidden');
          }
          this.renderUserChoiceText(visualUser, userAns === q.answer);
        } else {
          if (ansCorrectEl) ansCorrectEl.textContent = q.answer;
          ansOrigHint?.classList.add('hidden');
          this.renderUserChoiceText(userAns, userAns === q.answer);
        }

        const offCard = this.getEl('officialAnalysisCard');
        const offBody = this.getEl('officialAnalysisBody');
        if (offCard && offBody) {
          if (q.analysis) {
            offCard.classList.remove('hidden');
            offBody.innerHTML = scopeSet.has('analysis') ? highlightText(q.analysis, kw) : escapeHtml(q.analysis);
          } else {
            offCard.classList.add('hidden');
          }
        }

        const aiCard = this.getEl('aiAnalysisCard');
        const aiBody = this.getEl('aiAnalysisBody');
        if (aiCard && aiBody) {
          if (q.analysisAi) {
            aiCard.classList.remove('hidden');
            aiBody.innerHTML = scopeSet.has('analysisAi')
              ? highlightText(q.analysisAi, kw)
              : escapeHtml(q.analysisAi);
          } else {
            aiCard.classList.add('hidden');
          }
        }
      } else {
        this.getEl('officialAnalysisCard')?.classList.add('hidden');
        this.getEl('aiAnalysisCard')?.classList.add('hidden');
      }

      const noteCard = this.getEl('savedNoteCard');
      const noteBody = this.getEl('savedNoteBody');
      if (noteCard && noteBody) {
        if (savedNote) {
          noteCard.classList.remove('hidden');
          noteBody.innerHTML = scopeSet.has('note') ? highlightText(savedNote, kw) : escapeHtml(savedNote);
        } else {
          noteCard.classList.add('hidden');
        }
      }
    }

    // 9. 上下题按钮禁用态同步
    const isFirst = store.currentIndex <= 0;
    const isLast = store.currentIndex >= list.length - 1;
    const setDisabled = (id: string, disabled: boolean): void => {
      const btn = this.getEl<HTMLButtonElement>(id);
      if (btn) btn.disabled = disabled;
    };
    setDisabled('btnPrevDesktop', isFirst);
    setDisabled('btnPrevMobile', isFirst);
    setDisabled('btnNextDesktop', isLast);
    setDisabled('btnNextMobile', isLast);
  }

  private renderUserChoiceText(displayAns: string, isCorrect: boolean): void {
    const wrap = this.getEl('ansUserWrap');
    const textEl = this.getEl('ansUserText');
    if (!wrap || !textEl) return;

    if (displayAns) {
      wrap.classList.remove('hidden');
      textEl.textContent = displayAns;
      textEl.className = isCorrect ? 'text-success' : 'text-danger';
    } else {
      wrap.classList.add('hidden');
    }
  }

  /**
   * 渲染模拟考试自定义组卷弹窗中的多题型勾选与配额列表
   */
  public renderExamAllocationUI(candidatePool: readonly NormalizedQuestion[]): void {
    const listContainer = this.getEl('examTypeAllocList');
    const totalRow = this.getEl('examTotalCountRow');
    const colLabel = this.getEl('examAllocColLabel');
    const modeTabs = this.getEl('examAllocModeTabs');
    if (!listContainer) return;

    const isRatio = store.examAllocMode === 'ratio';
    totalRow?.classList.toggle('hidden', !isRatio);
    if (colLabel) colLabel.textContent = isRatio ? '比例权重 (%)' : '抽取题数';

    modeTabs?.querySelectorAll<HTMLElement>('.seg-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.alloc === store.examAllocMode);
    });

    const typeCounts = store.getQuestionTypeCounts(candidatePool);
    const allTypes = Array.from(store.getQuestionTypeCounts(store.allQuestions).keys());

    if (allTypes.length === 0) {
      listContainer.innerHTML = `<div style="padding: 16px; text-align: center; color: var(--text-muted); font-size: 13px;">当前题库为空</div>`;
      this.updateExamAllocSummary(candidatePool);
      return;
    }

    const frag = document.createDocumentFragment();
    allTypes.forEach((qtype) => {
      const available = typeCounts.get(qtype) || 0;
      if (!store.examTypeRules[qtype]) {
        const defaultCount = Math.min(available, Math.max(10, Math.round(100 / allTypes.length)));
        const defaultRatio = Math.round(100 / allTypes.length);
        store.examTypeRules[qtype] = {
          qtype,
          enabled: available > 0,
          count: defaultCount,
          ratio: defaultRatio
        };
      }
      const rule = store.examTypeRules[qtype];
      const checked = rule.enabled && available > 0;
      const inputVal = isRatio ? rule.ratio : Math.min(rule.count, available);
      const unitLabel = isRatio ? '%' : '题';

      const row = document.createElement('div');
      row.className = 'exam-alloc-row';
      row.dataset.qtype = qtype;
      row.innerHTML = `
        <label class="exam-alloc-left">
          <input type="checkbox" class="exam-type-check" data-qtype="${escapeHtml(qtype)}" ${checked ? 'checked' : ''} ${available === 0 ? 'disabled' : ''} />
          <span>${escapeHtml(qtype)}</span>
          <span class="exam-alloc-stock">（可用 ${available} 题）</span>
        </label>
        <div class="exam-alloc-right">
          <input
            type="number"
            class="field-input exam-alloc-input"
            data-qtype="${escapeHtml(qtype)}"
            min="0"
            max="${isRatio ? 1000 : available}"
            value="${inputVal}"
            ${!checked ? 'disabled' : ''}
          />
          <span>${unitLabel}</span>
        </div>
      `;
      frag.appendChild(row);
    });

    listContainer.innerHTML = '';
    listContainer.appendChild(frag);
    this.updateExamAllocSummary(candidatePool);
  }

  /**
   * 实时计算并展示当前模拟考试组卷配置的抽题汇总
   */
  public updateExamAllocSummary(candidatePool: readonly NormalizedQuestion[]): Record<string, number> {
    const summaryEl = this.getEl('examAllocSummary');
    const typeCounts = store.getQuestionTypeCounts(candidatePool);
    const allocation: Record<string, number> = {};

    const enabledRules = Object.values(store.examTypeRules).filter(
      (r) => r.enabled && (typeCounts.get(r.qtype) || 0) > 0
    );

    if (enabledRules.length === 0) {
      if (summaryEl) summaryEl.textContent = '请至少勾选一种有可用库存的题型';
      return allocation;
    }

    if (store.examAllocMode === 'count') {
      let sum = 0;
      const parts: string[] = [];
      enabledRules.forEach((r) => {
        const stock = typeCounts.get(r.qtype) || 0;
        const picked = Math.max(0, Math.min(Math.floor(r.count || 0), stock));
        allocation[r.qtype] = picked;
        sum += picked;
        parts.push(`${r.qtype} ${picked} 题`);
      });
      if (summaryEl) {
        summaryEl.textContent =
          sum > 0 ? `预计共抽取 ${sum} 题（${parts.join(' + ')}）` : '请为已勾选题型设置大于 0 的数量';
      }
      return allocation;
    }

    const totalInput = this.getEl<HTMLInputElement>('examTotalCountInput');
    const targetTotal = Math.max(1, parseInt(totalInput?.value || '100', 10) || 100);
    const ratioInputs = enabledRules.map((r) => ({
      key: r.qtype,
      weight: Math.max(0, Number(r.ratio) || 0),
      maxAvailable: typeCounts.get(r.qtype) || 0
    }));

    const allocated = allocateByRatio(targetTotal, ratioInputs);
    let actualTotal = 0;
    const detailParts: string[] = [];
    const totalWeight = ratioInputs.reduce((acc, item) => acc + item.weight, 0);

    enabledRules.forEach((r) => {
      const n = allocated[r.qtype] || 0;
      allocation[r.qtype] = n;
      actualTotal += n;
      const pct = totalWeight > 0 ? Math.round(((r.ratio || 0) / totalWeight) * 100) : 0;
      detailParts.push(`${r.qtype} ${n} 题（${pct}%）`);
    });

    if (summaryEl) {
      summaryEl.textContent =
        actualTotal > 0
          ? `预计共抽取 ${actualTotal} 题：${detailParts.join(' + ')}`
          : '请为已勾选题型设置大于 0 的比例权重';
    }
    return allocation;
  }

  /**
   * 更新模拟考试倒计时徽章（内置矢量时钟图标）
   */
  public updateExamTimer(remainingSec: number, visible: boolean): void {
    const badge = this.getEl('examTimerBadge');
    if (!badge) return;
    badge.classList.toggle('hidden', !visible);
    if (!visible) return;
    badge.innerHTML = `${renderIcon('clock', 'icon-svg icon-sm')}<span>${formatDuration(remainingSec)}</span>`;
    badge.classList.toggle('urgent', remainingSec > 0 && remainingSec <= 300);
  }

  /**
   * 渲染模拟考试成绩分析报告弹窗正文
   */
  public renderExamReport(data: ExamReportData): void {
    const body = this.getEl('examReportBody');
    if (!body) return;

    let rowsHtml = '';
    data.byType.forEach((st, qtype) => {
      const rate = st.total > 0 ? Math.round((st.correct / st.total) * 100) : 0;
      rowsHtml += `
        <tr>
          <td><strong>${escapeHtml(qtype)}</strong></td>
          <td>${st.total} 题</td>
          <td class="text-success">${st.correct} 题</td>
          <td class="text-danger">${st.total - st.correct} 题</td>
          <td><strong>${rate}%</strong></td>
        </tr>
      `;
    });

    const wrongCount = data.totalQuestions - data.totalCorrect;
    body.innerHTML = `
      <div class="report-score">
        <div class="report-score-num ${data.passed ? 'text-success' : 'text-danger'}">
          ${data.score}<span style="font-size: 16px; font-weight: 600;"> 分</span>
        </div>
        <div style="margin-top: 8px; font-weight: 700; font-size: 14.5px; color: var(--text-primary);">
          ${
            data.passed
              ? `成绩合格（及格线 ${data.passScore} 分）`
              : `未达及格线（${data.passScore} 分），错题已自动加入错题本`
          }
        </div>
        <div style="font-size: 12.5px; color: var(--text-muted); margin-top: 6px;">
          总题数 ${data.totalQuestions} 题 · 答对 ${data.totalCorrect} 题 · 错题/未答 ${wrongCount} 题 · 用时 ${formatDuration(data.usedSeconds)}
        </div>
      </div>

      <table class="report-table">
        <thead>
          <tr>
            <th>题型</th>
            <th>抽题数</th>
            <th>答对</th>
            <th>错题/未答</th>
            <th>得分率</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  }

  /**
   * 读取当前模拟考试来源池选项值
   */
  public getSelectedExamScope(): ExamSourceScope {
    const sel = this.getEl<HTMLSelectElement>('examScopeSelect');
    return (sel?.value as ExamSourceScope) || 'all';
  }
}

/** 导出全局渲染引擎单例 */
export const Renderer = new QuizRenderer();

