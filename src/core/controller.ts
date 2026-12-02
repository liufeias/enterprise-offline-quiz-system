/**
 * ============================================================================
 * 文件路径：src/core/controller.ts
 * 模块职责：核心业务流程控制器（自动保存、不干扰当前题的自由检索、稳定随机与组卷）
 * ----------------------------------------------------------------------------
 * 本轮核心缺陷修复与行为契约：
 * 1. 搜索范围与搜索关键词绝对不改变右侧当前题目：
 *    - 无论搜索框有词还是无词，勾选/取消「题干/选项/官方解析/AI解析/笔记」搜索范围，
 *      或输入/修改/清空搜索关键词，均严格锁定 store.activeQuestionId 不变；
 *    - 不会重置当前题的乱序选项视图（currentOptionView）或未提交的多选临时勾选；
 *    - 左侧答题卡实时反映最新检索结果，用户主动点击左侧题号或翻页时才切入目标题。
 * 2. 随机模式严格按需触发：
 *    - 仅当用户主动点击「随机」标签（switchSessionMode('random')）时，才调用
 *      store.regenerateRandomOrder() 重新洗牌并将当前题切换至新随机序列的第 1 题；
 *    - 处于随机模式期间调整任何搜索或筛选，均复用已有稳定随机权重，绝不意外跳题。
 * 3. 新增统一翻页方法 stepQuestion(delta)：
 *    - 当右侧当前题暂不在左侧检索结果中（currentIndex === -1）时，点击「下一题」
 *      顺滑切入检索结果第 1 题，点击「上一题」切入最后 1 题，零越界异常。
 * ============================================================================
 */

import { normalizeQuestions } from './normalizer';
import { store } from './store';
import { IOService } from '../services/io';
import { createEmptyUserState, StorageService } from '../services/storage';
import type {
  ExamAllocMode,
  ExamSourceScope,
  NormalizedQuestion,
  SearchScopeKey,
  SessionMode,
  StatusFilter,
  StudyViewMode
} from '../types/quiz';
import { FeedbackUI } from '../ui/feedback';
import { Renderer } from '../ui/renderer';
import { shuffle, tokenizeKeyword } from '../utils/helpers';

export interface RebuildListOptions {
  /**
   * 严格保持右侧当前显示的题目不变（用于搜索关键词变化、搜索范围调整）：
   * 即使当前题不再命中新的检索结果，也绝不切换右侧题目、不清空选项视图与多选勾选。
   */
  keepActiveQuestion?: boolean;
  /**
   * 尽量保持停留在指定题目 ID 上（用于常规题型/分类/状态筛选或切回顺序模式）：
   * 若该题仍在筛选结果中则维持不变，否则自然切换至新列表第 1 题。
   */
  preserveQuestionId?: string | null;
  /** 顺序全库无筛选时是否恢复历史断点位置 */
  restoreLastSeq?: boolean;
  /** 是否由用户明确触发了「随机」重排（仅此场景会强制重洗牌并切换至新随机第 1 题） */
  forceReshuffle?: boolean;
}

class QuizBusinessController {
  /* --------------------------------------------------------------------------
   * 一、自动跳转定时器生命周期管理
   * -------------------------------------------------------------------------- */

  /**
   * 取消正在倒计时的「答对自动跳转下一题」定时任务，防止手动切题时发生连跳
   */
  public cancelAutoJump(): void {
    if (store.autoJumpTimer !== null) {
      window.clearTimeout(store.autoJumpTimer);
      store.autoJumpTimer = null;
    }
    Renderer.getEl('autoJumpBar')?.classList.add('hidden');
  }

  /**
   * 做题模式下回答正确后按用户设定延迟自动跳转至下一题
   */
  private scheduleAutoJumpOnCorrect(): void {
    this.cancelAutoJump();
    if (!store.settings.autoNextOnCorrect) return;
    if (store.sessionMode === 'exam' || store.viewMode === 'recite') return;

    const listLen = store.filteredQuestions.length;
    if (listLen === 0) return;

    // 计算自动跳转的目标索引：若当前题不在检索列表中（-1），则进入结果第 1 题；否则前进一题
    const targetIdx = store.currentIndex < 0 ? 0 : store.currentIndex + 1;
    if (targetIdx >= listLen) {
      FeedbackUI.toast('已是当前列表最后一题', 'success', 1800);
      return;
    }

    const delayMs = Math.max(200, Number(store.settings.autoNextDelay) || 800);
    const bar = Renderer.getEl('autoJumpBar');
    const txt = Renderer.getEl('autoJumpText');
    if (txt) {
      txt.textContent = `回答正确，${(delayMs / 1000).toFixed(1)} 秒后自动跳转`;
    }
    bar?.classList.remove('hidden');

    const expectedQid = store.activeQuestionId;
    store.autoJumpTimer = window.setTimeout(() => {
      store.autoJumpTimer = null;
      bar?.classList.add('hidden');
      // 并发安全校验：仅当用户尚未手动离开当前题目时执行自动跳转
      if (store.activeQuestionId === expectedQid && targetIdx < store.filteredQuestions.length) {
        this.jumpTo(targetIdx);
      }
    }, delayMs);
  }

  /* --------------------------------------------------------------------------
   * 二、多维筛选与自由字段范围检索引擎
   * -------------------------------------------------------------------------- */

  /**
   * 校验单道题目是否命中用户勾选的搜索范围与全部空格分隔词条（多词 AND 逻辑）
   */
  private matchesSearch(
    q: NormalizedQuestion,
    tokens: readonly string[],
    scopes: readonly SearchScopeKey[]
  ): boolean {
    if (tokens.length === 0) return true;
    const activeScopes: readonly SearchScopeKey[] = scopes.length > 0 ? scopes : ['stem'];
    const idx = q.searchIndex;
    const noteLower = activeScopes.includes('note')
      ? (store.userState.notes[q.id] || '').toLowerCase()
      : '';

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      let matchedAnyScope = false;

      for (let j = 0; j < activeScopes.length; j++) {
        const scope = activeScopes[j];
        if (scope === 'stem') {
          if ((idx ? idx.stem : q.stem.toLowerCase()).includes(token)) {
            matchedAnyScope = true;
            break;
          }
        } else if (scope === 'options') {
          const optText = idx ? idx.options : q.options.map((o) => o.text).join('\n').toLowerCase();
          if (optText.includes(token)) {
            matchedAnyScope = true;
            break;
          }
        } else if (scope === 'analysis') {
          if ((idx ? idx.analysis : q.analysis.toLowerCase()).includes(token)) {
            matchedAnyScope = true;
            break;
          }
        } else if (scope === 'analysisAi') {
          if ((idx ? idx.analysisAi : q.analysisAi.toLowerCase()).includes(token)) {
            matchedAnyScope = true;
            break;
          }
        } else if (scope === 'note') {
          if (noteLower.includes(token)) {
            matchedAnyScope = true;
            break;
          }
        }
      }

      if (!matchedAnyScope) return false;
    }

    return true;
  }

  /**
   * 根据当前会话模式与筛选条件重建左侧活动题目序列，并按策略决定右侧当前题目
   */
  public rebuildFilteredList(options: RebuildListOptions = {}): void {
    const prevActiveQid = store.activeQuestionId;

    // 模拟考试模式：严格使用考试试卷序列
    if (store.sessionMode === 'exam') {
      this.cancelAutoJump();
      store.filteredQuestions = store.exam.questions;
      const safeIdx = Math.max(0, Math.min(store.currentIndex, store.filteredQuestions.length - 1));
      store.currentIndex = store.filteredQuestions.length > 0 ? safeIdx : -1;
      store.activeQuestionId =
        store.currentIndex >= 0 ? store.filteredQuestions[store.currentIndex].id : null;
      Renderer.renderModeAndViewTabs();
      Renderer.renderCardGridFull();
      Renderer.renderQuestion();
      return;
    }

    const { qtype, gz, status, keyword, searchScopes } = store.filters;
    const tokens = tokenizeKeyword(keyword);

    // 1. 按常规条件 + 自由搜索范围过滤题目集合
    let result = store.allQuestions.filter((q) => {
      if (qtype !== 'all' && q.qtype !== qtype) return false;
      if (gz !== 'all' && q.gz !== gz) return false;

      const rec = store.userState.records[q.id];
      if (status === 'unanswered' && rec) return false;
      if (status === 'correct' && (!rec || !rec.isCorrect)) return false;
      if (status === 'wrong' && !store.wrongSet.has(q.id)) return false;
      if (status === 'fav' && !store.favSet.has(q.id)) return false;
      if (status === 'note' && (store.userState.notes[q.id] || '').trim().length === 0) return false;

      if (tokens.length > 0 && !this.matchesSearch(q, tokens, searchScopes)) {
        return false;
      }
      return true;
    });

    // 2. 随机模式下：仅当明确传入 forceReshuffle 时重新洗牌，否则复用既定稳定随机权重排序
    if (store.sessionMode === 'random') {
      if (options.forceReshuffle) {
        store.regenerateRandomOrder();
      } else {
        store.ensureRandomOrder();
      }
      result = result.slice().sort((a, b) => {
        const rankA = store.randomOrderMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const rankB = store.randomOrderMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return rankA - rankB;
      });
    }

    store.filteredQuestions = result;

    // 3. 决定右侧展示的 activeQuestionId 与左侧高亮索引 currentIndex
    if (options.forceReshuffle) {
      // 用户明确触发随机：强制切换到新随机序列的第 1 题
      this.cancelAutoJump();
      store.currentIndex = result.length > 0 ? 0 : -1;
      store.activeQuestionId = result.length > 0 ? result[0].id : null;
    } else if (options.keepActiveQuestion && prevActiveQid && store.questionById.has(prevActiveQid)) {
      // 搜索关键词或搜索范围变动：绝对锁定右侧当前题不变，仅同步其在左侧新检索结果中的位置
      store.activeQuestionId = prevActiveQid;
      store.currentIndex = store.findActiveIndexInFiltered();
    } else {
      // 常规筛选切换或初始化加载：尽量保持当前题，不在结果中时回落至断点或第 1 题
      let nextIdx = result.length > 0 ? 0 : -1;
      if (options.preserveQuestionId) {
        const foundIdx = result.findIndex((q) => q.id === options.preserveQuestionId);
        if (foundIdx >= 0) nextIdx = foundIdx;
      } else if (
        options.restoreLastSeq &&
        store.sessionMode === 'seq' &&
        qtype === 'all' &&
        gz === 'all' &&
        status === 'all' &&
        tokens.length === 0 &&
        store.userState.lastSeqId
      ) {
        const savedIdx = result.findIndex((q) => q.id === store.userState.lastSeqId);
        if (savedIdx >= 0) nextIdx = savedIdx;
      }
      store.currentIndex = nextIdx;
      store.activeQuestionId = nextIdx >= 0 ? result[nextIdx].id : null;
    }

    // 仅当右侧实际展示的题目 ID 发生变化时，才清理自动跳题、多选临时勾选与乱序选项缓存
    if (store.activeQuestionId !== prevActiveQid) {
      this.cancelAutoJump();
      store.multiTempSet.clear();
      store.currentOptionView = [];
      store.currentOptionViewQid = null;
    }

    Renderer.renderModeAndViewTabs();
    Renderer.renderCardGridFull();
    Renderer.renderQuestion();
  }

  /**
   * 更新任意筛选或搜索条件
   * 关键保障：
   * - 仅调整搜索范围（searchScopes）或修改/清空搜索关键词（keyword）时，
   *   绝对不会改变右侧当前展示的题目（keepActiveQuestion: true）；
   * - 当搜索框为空且仅修改搜索范围时，直接持久化偏好即可，连左侧列表与右侧画面都无需重绘。
   */
  public updateFilter(patch: {
    qtype?: string;
    gz?: string;
    status?: StatusFilter;
    keyword?: string;
    searchScopes?: SearchScopeKey[];
  }): void {
    const isStructuralFilterChange =
      patch.qtype !== undefined || patch.gz !== undefined || patch.status !== undefined;
    const isSearchOnlyChange =
      !isStructuralFilterChange && (patch.keyword !== undefined || patch.searchScopes !== undefined);

    if (patch.qtype !== undefined) store.filters.qtype = patch.qtype;
    if (patch.gz !== undefined) store.filters.gz = patch.gz;
    if (patch.status !== undefined) store.filters.status = patch.status;
    if (patch.keyword !== undefined) store.filters.keyword = patch.keyword;
    if (patch.searchScopes !== undefined) {
      store.filters.searchScopes = [...patch.searchScopes];
      store.settings.searchScopes = [...patch.searchScopes];
      store.persistSettings();
    }

    Renderer.renderDynamicFilters();

    // 极速零扰动路径：当前没有输入搜索关键词，且用户仅调整了搜索范围勾选
    if (
      !isStructuralFilterChange &&
      patch.keyword === undefined &&
      patch.searchScopes !== undefined &&
      store.filters.keyword.trim() === ''
    ) {
      return;
    }

    if (isSearchOnlyChange) {
      // 有无搜索词、调整搜索范围均严格锁定当前题目不变
      this.rebuildFilteredList({ keepActiveQuestion: true });
      return;
    }

    // 题型/分类/状态筛选变更：若当前题仍在新列表中则保留，否则展示新列表第 1 题
    this.rebuildFilteredList({ preserveQuestionId: store.activeQuestionId });
  }

  /**
   * 重置所有常规筛选条件与搜索框（保留用户勾选的搜索范围偏好与当前题焦点）
   */
  public resetAllFilters(): void {
    const prevQid = store.activeQuestionId;
    store.filters.qtype = 'all';
    store.filters.gz = 'all';
    store.filters.status = 'all';
    store.filters.keyword = '';
    const searchInput = Renderer.getEl<HTMLInputElement>('searchInput');
    if (searchInput) searchInput.value = '';
    Renderer.renderDynamicFilters();
    this.rebuildFilteredList({
      preserveQuestionId: prevQid,
      restoreLastSeq: !prevQid
    });
  }

  /* --------------------------------------------------------------------------
   * 三、切题导航、会话模式切换与「做题 ↔ 背题」无损切换
   * -------------------------------------------------------------------------- */

  /**
   * 相对步进切题（上一题 -1 / 下一题 +1）
   * 容错处理：当右侧当前题暂不在左侧搜索结果中（currentIndex === -1）时，
   * 点击「下一题」平滑进入检索结果第 1 题，点击「上一题」进入最后 1 题。
   */
  public stepQuestion(delta: number): void {
    const listLen = store.filteredQuestions.length;
    if (listLen === 0) return;

    if (store.currentIndex < 0) {
      this.jumpTo(delta > 0 ? 0 : listLen - 1);
      return;
    }
    this.jumpTo(store.currentIndex + delta);
  }

  /**
   * 跳转至左侧活动列表的指定索引，同步更新右侧 activeQuestionId 并执行 O(1) 答题卡增量刷新
   */
  public jumpTo(targetIndex: number): void {
    const list = store.filteredQuestions;
    if (list.length === 0) return;

    const safeIdx = Math.max(0, Math.min(list.length - 1, targetIndex));
    const targetQuestion = list[safeIdx];
    if (!targetQuestion) return;

    if (
      safeIdx === store.currentIndex &&
      store.activeQuestionId === targetQuestion.id &&
      store.currentOptionViewQid === targetQuestion.id
    ) {
      return;
    }

    this.cancelAutoJump();
    const prevIdx = store.currentIndex;
    store.currentIndex = safeIdx;
    store.activeQuestionId = targetQuestion.id;
    store.multiTempSet.clear();
    store.currentOptionView = [];
    store.currentOptionViewQid = null;

    // 顺序全库无筛选状态下自动记录断点位置
    if (
      store.sessionMode === 'seq' &&
      store.filters.qtype === 'all' &&
      store.filters.gz === 'all' &&
      store.filters.status === 'all' &&
      store.filters.keyword.trim() === ''
    ) {
      store.userState.lastSeqId = targetQuestion.id;
      store.persistUserState();
    }

    if (prevIdx >= 0) Renderer.updateCardCell(prevIdx, false);
    Renderer.updateCardCell(safeIdx, true);
    Renderer.renderQuestion();
  }

  /**
   * 切换会话主模式（顺序 / 随机 / 模拟考试）
   * 规则：仅当明确触发「随机」时重新洗牌并改变当前题目；切回「顺序」保持当前题不变。
   */
  public async switchSessionMode(targetMode: SessionMode): Promise<void> {
    if (targetMode === 'exam') {
      this.openExamConfigModal();
      return;
    }

    if (store.sessionMode === 'exam' && store.exam.active && !store.exam.submitted) {
      const ok = await FeedbackUI.confirm({
        title: '退出模拟考试',
        message: '当前考试尚未交卷，退出后本次临时答卷不会计分保存，是否确认退出？',
        confirmText: '确认退出',
        danger: true
      });
      if (!ok) return;
    }

    const wasAlreadyRandom = store.sessionMode === 'random';
    const prevQid = store.activeQuestionId;

    this.stopExamTimer();
    store.exam.active = false;
    store.sessionMode = targetMode;

    Renderer.getEl('examBanner')?.classList.add('hidden');
    Renderer.renderModeAndViewTabs();

    if (targetMode === 'random') {
      // 用户明确触发随机：重新洗牌并切换至新随机序列的第 1 题
      this.rebuildFilteredList({ forceReshuffle: true });
      if (wasAlreadyRandom && store.filteredQuestions.length > 1) {
        FeedbackUI.toast('已重新随机排序题目', 'info', 1400);
      }
      return;
    }

    // 切回顺序刷题：保持当前展示题目不变（若无当前题则恢复顺序断点）
    this.rebuildFilteredList({
      preserveQuestionId: prevQid,
      restoreLastSeq: !prevQid
    });
  }

  /**
   * 自由切换「做题模式」与「背题模式」，严格保持当前显示的题目不变
   */
  public switchViewMode(targetView: StudyViewMode): void {
    if (store.viewMode === targetView) return;

    if (store.sessionMode === 'exam' && !store.exam.submitted && targetView === 'recite') {
      FeedbackUI.toast('模拟考试交卷前不可开启背题模式', 'warning', 2200);
      return;
    }

    this.cancelAutoJump();
    store.viewMode = targetView;
    store.multiTempSet.clear();
    store.currentOptionView = [];
    store.currentOptionViewQid = null;

    Renderer.renderModeAndViewTabs();
    Renderer.renderQuestion();
    FeedbackUI.toast(targetView === 'recite' ? '已切换至背题模式' : '已切换至做题模式', 'info', 1300);
  }

  /**
   * 快捷翻转「做题 / 背题」视图
   */
  public toggleViewMode(): void {
    const nextView: StudyViewMode = store.viewMode === 'practice' ? 'recite' : 'practice';
    this.switchViewMode(nextView);
  }

  /* --------------------------------------------------------------------------
   * 四、作答判题、重做、收藏与笔记（全自动持久化）
   * -------------------------------------------------------------------------- */

  /**
   * 处理选项点击或键盘选答
   */
  public handleOptionSelect(optKey: string): void {
    const q = store.getCurrentQuestion();
    if (!q) return;

    if (store.viewMode === 'recite') return;
    if (store.sessionMode === 'exam' && store.exam.submitted) return;
    if (store.sessionMode !== 'exam' && store.userState.records[q.id]) return;

    if (q.isMulti) {
      if (store.sessionMode === 'exam') {
        const curSet = new Set((store.exam.answers[q.id] || '').split('').filter(Boolean));
        if (curSet.has(optKey)) curSet.delete(optKey);
        else curSet.add(optKey);
        store.exam.answers[q.id] = Array.from(curSet).sort().join('');
        if (store.currentIndex >= 0) Renderer.updateCardCell(store.currentIndex, false);
        Renderer.renderQuestion();
      } else {
        if (store.multiTempSet.has(optKey)) store.multiTempSet.delete(optKey);
        else store.multiTempSet.add(optKey);
        Renderer.renderQuestion();
      }
      return;
    }

    if (store.sessionMode === 'exam') {
      store.exam.answers[q.id] = optKey;
      if (store.currentIndex >= 0) Renderer.updateCardCell(store.currentIndex, false);
      Renderer.renderQuestion();

      if (store.settings.autoNextOnCorrect && store.currentIndex >= 0 && store.currentIndex < store.filteredQuestions.length - 1) {
        this.cancelAutoJump();
        const curIdx = store.currentIndex;
        const quickDelay = Math.min(450, Number(store.settings.autoNextDelay) || 400);
        store.autoJumpTimer = window.setTimeout(() => {
          store.autoJumpTimer = null;
          if (store.sessionMode === 'exam' && !store.exam.submitted && store.currentIndex === curIdx) {
            this.jumpTo(curIdx + 1);
          }
        }, quickDelay);
      }
      return;
    }

    this.commitPracticeAnswer(q, optKey);
  }

  /**
   * 确认提交多选题已勾选答案
   */
  public confirmMultiChoice(): void {
    const q = store.getCurrentQuestion();
    if (!q || !q.isMulti) return;
    if (store.multiTempSet.size === 0) {
      FeedbackUI.toast('请先选择至少一个选项', 'warning', 1800);
      return;
    }
    const userAns = Array.from(store.multiTempSet).sort().join('');
    store.multiTempSet.clear();
    this.commitPracticeAnswer(q, userAns);
  }

  /**
   * 结算练习模式答案并实时自动保存
   */
  private commitPracticeAnswer(q: NormalizedQuestion, userAns: string): void {
    const isCorrect = userAns === q.answer;
    store.userState.records[q.id] = {
      userAns,
      isCorrect,
      updatedAt: Date.now()
    };

    if (isCorrect) {
      store.userState.currentStreak += 1;
      if (store.userState.currentStreak > store.userState.bestStreak) {
        store.userState.bestStreak = store.userState.currentStreak;
      }
      if (store.settings.autoRemoveWrong && store.wrongSet.has(q.id)) {
        store.wrongSet.delete(q.id);
        FeedbackUI.toast('已答对，自动移出错题本', 'success', 1500);
      }
    } else {
      store.userState.currentStreak = 0;
      store.wrongSet.add(q.id);
    }

    store.persistUserState();
    Renderer.renderStats();
    if (store.currentIndex >= 0) Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();

    if (isCorrect) {
      this.scheduleAutoJumpOnCorrect();
    }
  }

  /**
   * 清除单题作答记录并重新作答
   */
  public redoCurrentQuestion(): void {
    const q = store.getCurrentQuestion();
    if (!q || store.sessionMode === 'exam') return;

    this.cancelAutoJump();
    delete store.userState.records[q.id];
    store.multiTempSet.clear();
    if (store.viewMode === 'recite') {
      store.viewMode = 'practice';
      Renderer.renderModeAndViewTabs();
    }
    store.persistUserState();
    Renderer.renderStats();
    if (store.currentIndex >= 0) Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();
  }

  /**
   * 切换收藏状态并自动保存
   */
  public toggleFavorite(): void {
    const q = store.getCurrentQuestion();
    if (!q) return;

    if (store.favSet.has(q.id)) {
      store.favSet.delete(q.id);
      FeedbackUI.toast('已取消收藏', 'info', 1200);
    } else {
      store.favSet.add(q.id);
      FeedbackUI.toast('已加入收藏', 'success', 1200);
    }

    store.persistUserState();
    Renderer.renderStats();
    if (store.currentIndex >= 0) Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();
  }

  /**
   * 打开或收起个人笔记编辑器
   */
  public toggleNoteEditor(forceOpen = false): void {
    const q = store.getCurrentQuestion();
    if (!q) return;

    this.cancelAutoJump();
    const wrap = Renderer.getEl('noteEditorWrap');
    const textarea = Renderer.getEl<HTMLTextAreaElement>('noteTextarea');
    if (!wrap || !textarea) return;

    const shouldOpen = forceOpen || wrap.classList.contains('hidden');
    wrap.classList.toggle('hidden', !shouldOpen);
    if (shouldOpen) {
      textarea.value = store.userState.notes[q.id] || '';
      textarea.focus();
    }
  }

  /**
   * 保存当前题目的个人笔记并自动持久化
   */
  public saveCurrentNote(): void {
    const q = store.getCurrentQuestion();
    const textarea = Renderer.getEl<HTMLTextAreaElement>('noteTextarea');
    if (!q || !textarea) return;

    const text = textarea.value.trim();
    if (text) {
      store.userState.notes[q.id] = text;
      FeedbackUI.toast('笔记已保存', 'success', 1400);
    } else {
      delete store.userState.notes[q.id];
      FeedbackUI.toast('笔记已清空', 'info', 1400);
    }

    store.persistUserState();
    Renderer.getEl('noteEditorWrap')?.classList.add('hidden');
    Renderer.renderStats();
    if (store.currentIndex >= 0) Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();
  }

  /* --------------------------------------------------------------------------
   * 五、高自由度多题型模拟考试组卷子系统
   * -------------------------------------------------------------------------- */

  public getExamCandidatePool(scope: ExamSourceScope): NormalizedQuestion[] {
    if (scope === 'unanswered') {
      return store.allQuestions.filter((q) => !store.userState.records[q.id]);
    }
    if (scope === 'wrong') {
      return store.allQuestions.filter((q) => store.wrongSet.has(q.id));
    }
    if (scope === 'filtered') {
      return store.sessionMode === 'exam' ? store.allQuestions : store.filteredQuestions;
    }
    return store.allQuestions;
  }

  public openExamConfigModal(): void {
    if (store.allQuestions.length === 0) {
      FeedbackUI.toast('尚未加载题库', 'warning');
      return;
    }
    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.renderExamAllocationUI(pool);
    FeedbackUI.openModal('examConfigModal');
  }

  public setExamAllocMode(mode: ExamAllocMode): void {
    store.examAllocMode = mode;
    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.renderExamAllocationUI(pool);
  }

  public refreshExamAllocForScope(): void {
    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.renderExamAllocationUI(pool);
  }

  public updateExamTypeRule(qtype: string, patch: { enabled?: boolean; value?: number }): void {
    const rule = store.examTypeRules[qtype];
    if (!rule) return;

    if (patch.enabled !== undefined) rule.enabled = patch.enabled;
    if (patch.value !== undefined && Number.isFinite(patch.value)) {
      const safeVal = Math.max(0, Math.floor(patch.value));
      if (store.examAllocMode === 'ratio') rule.ratio = safeVal;
      else rule.count = safeVal;
    }

    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.updateExamAllocSummary(pool);
  }

  public startMockExam(): void {
    const scope = Renderer.getSelectedExamScope();
    const pool = this.getExamCandidatePool(scope);
    const allocation = Renderer.updateExamAllocSummary(pool);

    const byTypeMap = new Map<string, NormalizedQuestion[]>();
    pool.forEach((q) => {
      const bucket = byTypeMap.get(q.qtype);
      if (bucket) bucket.push(q);
      else byTypeMap.set(q.qtype, [q]);
    });

    const paper: NormalizedQuestion[] = [];
    Object.entries(allocation).forEach(([qtype, targetCount]) => {
      if (targetCount <= 0) return;
      const bucket = byTypeMap.get(qtype) || [];
      if (bucket.length === 0) return;
      paper.push(...shuffle(bucket).slice(0, Math.min(targetCount, bucket.length)));
    });

    if (paper.length === 0) {
      FeedbackUI.toast('抽题总数为 0，请检查题型勾选与配额设置', 'warning', 2600);
      return;
    }

    const durationInput = Renderer.getEl<HTMLInputElement>('examDurationInput');
    const passInput = Renderer.getEl<HTMLInputElement>('examPassScoreInput');
    const durationMin = Math.max(0, parseInt(durationInput?.value || '90', 10) || 0);
    const passScore = Math.max(1, Math.min(100, parseInt(passInput?.value || '80', 10) || 80));

    this.stopExamTimer();
    this.cancelAutoJump();

    store.sessionMode = 'exam';
    store.viewMode = 'practice';
    store.exam = {
      active: true,
      submitted: false,
      questions: paper,
      answers: {},
      durationSec: durationMin * 60,
      remainingSec: durationMin * 60,
      startedAt: Date.now(),
      passScore,
      timerHandle: null
    };
    store.currentIndex = 0;
    store.activeQuestionId = paper[0].id;
    store.currentOptionView = [];
    store.currentOptionViewQid = null;
    store.multiTempSet.clear();

    FeedbackUI.closeModal('examConfigModal');
    Renderer.getEl('examBanner')?.classList.remove('hidden');
    Renderer.getEl('btnSubmitExam')?.classList.remove('hidden');
    Renderer.getEl('btnShowReport')?.classList.add('hidden');

    const statusText = Renderer.getEl('examStatusText');
    if (statusText) {
      statusText.textContent = `模拟考试进行中（共 ${paper.length} 题，${passScore} 分及格）`;
    }

    if (durationMin > 0) {
      Renderer.updateExamTimer(store.exam.remainingSec, true);
      store.exam.timerHandle = window.setInterval(() => {
        store.exam.remainingSec -= 1;
        Renderer.updateExamTimer(store.exam.remainingSec, true);
        if (store.exam.remainingSec <= 0) {
          void this.submitMockExam(true);
        }
      }, 1000);
    } else {
      Renderer.updateExamTimer(0, false);
    }

    this.rebuildFilteredList();
    FeedbackUI.toast(`试卷已生成，共 ${paper.length} 题`, 'success', 2000);
  }

  public stopExamTimer(): void {
    if (store.exam.timerHandle !== null) {
      window.clearInterval(store.exam.timerHandle);
      store.exam.timerHandle = null;
    }
  }

  public async submitMockExam(isTimeout = false): Promise<void> {
    if (!store.exam.active || store.exam.submitted) return;

    const total = store.exam.questions.length;
    const answeredCount = Object.values(store.exam.answers).filter((v) => v.trim().length > 0).length;

    if (!isTimeout && answeredCount < total) {
      const ok = await FeedbackUI.confirm({
        title: '确认交卷',
        message: `尚有 ${total - answeredCount} 道题未作答，确认现在交卷评分吗？`,
        confirmText: '立即交卷'
      });
      if (!ok) return;
    }

    this.stopExamTimer();
    this.cancelAutoJump();
    store.exam.submitted = true;

    const usedSeconds = Math.max(1, Math.round((Date.now() - store.exam.startedAt) / 1000));
    let totalCorrect = 0;
    const byType = new Map<string, { total: number; correct: number }>();

    store.exam.questions.forEach((q) => {
      const uAns = store.exam.answers[q.id] || '';
      const isRight = uAns === q.answer;
      const bucket = byType.get(q.qtype) || { total: 0, correct: 0 };
      bucket.total += 1;
      if (isRight) {
        totalCorrect += 1;
        bucket.correct += 1;
      } else {
        store.wrongSet.add(q.id);
      }
      byType.set(q.qtype, bucket);

      store.userState.records[q.id] = {
        userAns: uAns,
        isCorrect: isRight,
        updatedAt: Date.now()
      };
    });

    store.persistUserState();

    const score = Math.round((totalCorrect / total) * 100);
    const passed = score >= store.exam.passScore;

    Renderer.getEl('btnSubmitExam')?.classList.add('hidden');
    Renderer.getEl('btnShowReport')?.classList.remove('hidden');
    const statusText = Renderer.getEl('examStatusText');
    if (statusText) {
      statusText.innerHTML = `${passed ? '成绩合格' : '未达及格线'} · 得分 <strong>${score} 分</strong>（对 ${totalCorrect}/${total} 题）`;
    }

    Renderer.renderExamReport({
      score,
      passed,
      passScore: store.exam.passScore,
      totalCorrect,
      totalQuestions: total,
      usedSeconds,
      byType
    });
    FeedbackUI.openModal('examReportModal');

    Renderer.renderStats();
    Renderer.renderCardGridFull();
    Renderer.renderQuestion();
  }

  public reviewExamWrongOnly(): void {
    const wrongList = store.exam.questions.filter(
      (q) => (store.exam.answers[q.id] || '') !== q.answer
    );
    if (wrongList.length === 0) {
      FeedbackUI.toast('本次模拟考试全部答对，无错题', 'success');
      FeedbackUI.closeModal('examReportModal');
      return;
    }

    store.exam.questions = wrongList;
    store.currentIndex = 0;
    store.activeQuestionId = wrongList[0].id;
    FeedbackUI.closeModal('examReportModal');
    this.rebuildFilteredList();
    FeedbackUI.toast(`已切换至本次错题复盘（共 ${wrongList.length} 题）`, 'info');
  }

  /* --------------------------------------------------------------------------
   * 六、题库导入合并、纯净独立包打包、进度备份与清理
   * -------------------------------------------------------------------------- */

  public async importQuestionFiles(files: FileList | null): Promise<void> {
    if (store.isEmbeddedLocked) {
      FeedbackUI.toast('当前为内嵌题库纯净版，不支持导入或修改题库', 'warning');
      return;
    }
    if (!files || files.length === 0) return;

    const prevTotal = store.allQuestions.length;
    const prevActiveQid = store.activeQuestionId;
    const { questions, okFiles, failedFiles } = await IOService.parseQuestionFiles(files);

    if (okFiles === 0) {
      FeedbackUI.toast(`导入失败：${failedFiles.join('；')}`, 'error', 4000);
      return;
    }

    store.setQuestions(normalizeQuestions([...store.allQuestions, ...questions]));
    const saved = await StorageService.saveBank(store.allQuestions);
    const netAdded = store.allQuestions.length - prevTotal;

    store.examTypeRules = {};

    Renderer.renderWorkspaceVisibility(true);
    Renderer.renderDynamicFilters();
    Renderer.renderStats();
    this.rebuildFilteredList({
      preserveQuestionId: prevActiveQid,
      restoreLastSeq: prevTotal === 0
    });

    if (failedFiles.length > 0) {
      FeedbackUI.toast(
        `已导入 ${okFiles} 个文件（共 ${store.allQuestions.length} 题），失败：${failedFiles.join('，')}`,
        'warning',
        4200
      );
    } else if (!saved) {
      FeedbackUI.toast(
        `已载入 ${store.allQuestions.length} 题（本地存储受限，建议打包独立 HTML 保存）`,
        'warning',
        3800
      );
    } else {
      FeedbackUI.toast(
        `导入完成，净新增 ${netAdded} 题，当前共 ${store.allQuestions.length} 题`,
        'success',
        2600
      );
    }
  }

  public async packStandaloneHtml(): Promise<void> {
    const res = await IOService.exportStandaloneHtml(
      store.allQuestions,
      store.settings,
      store.isEmbeddedLocked
    );
    FeedbackUI.toast(res.message, res.level, res.ok ? 3200 : 4500);
  }

  public exportProgress(): void {
    IOService.exportProgressBackup(store.userState, store.settings);
    FeedbackUI.toast('进度与笔记备份已下载', 'success');
  }

  public async importProgressFile(file: File | undefined): Promise<void> {
    if (!file) return;
    try {
      const { userState, settings } = await IOService.parseProgressBackupFile(file);
      store.userState = userState;
      store.syncSetsFromUserState();
      store.persistUserState();

      if (settings) {
        store.settings = settings;
        store.filters.searchScopes = [...settings.searchScopes];
        store.persistSettings();
      }

      Renderer.applyVisualPreferences();
      if (store.allQuestions.length > 0) {
        Renderer.renderDynamicFilters();
        Renderer.renderStats();
        this.rebuildFilteredList({ keepActiveQuestion: true });
      }
      FeedbackUI.toast('刷题进度与笔记已恢复', 'success');
    } catch {
      FeedbackUI.toast('备份文件格式无效，请检查所选文件', 'error');
    }
  }

  public exportWrongBookTxt(): void {
    const exportedCount = IOService.exportWrongBookText(
      store.allQuestions,
      store.wrongSet,
      store.userState.notes
    );
    if (exportedCount === 0) {
      FeedbackUI.toast('当前错题本为空', 'info');
    } else {
      FeedbackUI.toast(`已导出 ${exportedCount} 道错题打印讲义`, 'success');
    }
  }

  public async resetPracticeRecords(): Promise<void> {
    const ok = await FeedbackUI.confirm({
      title: '清空做题记录',
      message: '确认清空所有历史作答记录、连对计数和错题本吗？（个人收藏夹与笔记将被保留）',
      confirmText: '确认清空',
      danger: true
    });
    if (!ok) return;

    this.cancelAutoJump();
    const keepFavs = [...store.userState.favIds];
    const keepNotes = { ...store.userState.notes };
    store.userState = {
      ...createEmptyUserState(),
      favIds: keepFavs,
      notes: keepNotes
    };
    store.syncSetsFromUserState();
    store.persistUserState();

    Renderer.renderStats();
    this.rebuildFilteredList({ keepActiveQuestion: true });
    FeedbackUI.toast('已清空做题记录与错题本', 'info');
  }

  public async clearLocalBank(): Promise<void> {
    if (store.isEmbeddedLocked) {
      FeedbackUI.toast('内嵌题库纯净版不支持清空题库', 'warning');
      return;
    }
    const ok = await FeedbackUI.confirm({
      title: '清空本地题库',
      message: '确认删除浏览器中缓存的题库数据吗？删除后需重新导入 JSON 文件。',
      confirmText: '确认清空',
      danger: true
    });
    if (!ok) return;

    this.stopExamTimer();
    this.cancelAutoJump();
    await StorageService.clearBank();
    store.setQuestions([]);
    store.filteredQuestions = [];
    store.activeQuestionId = null;
    store.currentIndex = -1;
    store.randomOrderMap.clear();
    store.examTypeRules = {};
    store.sessionMode = 'seq';

    FeedbackUI.closeModal('settingsModal');
    Renderer.renderWorkspaceVisibility(false);
    FeedbackUI.toast('本地题库已清空', 'info');
  }
}

/** 导出全局核心业务控制器单例 */
export const Controller = new QuizBusinessController();

