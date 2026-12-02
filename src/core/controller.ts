/**
 * ============================================================================
 * 文件路径：src/core/controller.ts
 * 模块职责：核心业务流程控制器（自动保存、自由搜索、无损背题切换与多题型组卷）
 * ----------------------------------------------------------------------------
 * 本轮优化说明：
 * 全面清理所有交互提示中的 Emoji 与浮夸感叹文案，统一为克制、准确、专业的产品提示语，
 * 同时完整保留自动落盘、自由搜索范围、做题/背题无损切题与最大余额法模拟组卷能力。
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
  /** 重建筛选列表后尽量保持停留在指定题目 ID 上 */
  preserveQuestionId?: string | null;
  /** 顺序全库无筛选时是否恢复历史断点位置 */
  restoreLastSeq?: boolean;
}

class QuizBusinessController {
  /* --------------------------------------------------------------------------
   * 一、自动跳题定时器生命周期管理
   * -------------------------------------------------------------------------- */

  /**
   * 取消正在倒计时的「答对自动跳转下一题」任务，防止手动切题时发生连跳
   */
  public cancelAutoJump(): void {
    if (store.autoJumpTimer !== null) {
      window.clearTimeout(store.autoJumpTimer);
      store.autoJumpTimer = null;
    }
    Renderer.getEl('autoJumpBar')?.classList.add('hidden');
  }

  /**
   * 做题模式下回答正确后按用户设定延迟自动切换至下一题
   */
  private scheduleAutoJumpOnCorrect(): void {
    this.cancelAutoJump();
    if (!store.settings.autoNextOnCorrect) return;
    if (store.sessionMode === 'exam' || store.viewMode === 'recite') return;

    if (store.currentIndex >= store.filteredQuestions.length - 1) {
      FeedbackUI.toast('已是当前列表最后一题', 'success', 1800);
      return;
    }

    const delayMs = Math.max(200, Number(store.settings.autoNextDelay) || 800);
    const bar = Renderer.getEl('autoJumpBar');
    const txt = Renderer.getEl('autoJumpText');
    if (txt) {
      txt.textContent = `回答正确，${(delayMs / 1000).toFixed(1)} 秒后进入下一题`;
    }
    bar?.classList.remove('hidden');

    const expectedIdx = store.currentIndex;
    store.autoJumpTimer = window.setTimeout(() => {
      store.autoJumpTimer = null;
      bar?.classList.add('hidden');
      if (store.currentIndex === expectedIdx && expectedIdx < store.filteredQuestions.length - 1) {
        this.jumpTo(expectedIdx + 1);
      }
    }, delayMs);
  }

  /* --------------------------------------------------------------------------
   * 二、多维筛选与自由字段范围检索引擎
   * -------------------------------------------------------------------------- */

  /**
   * 校验单道题目是否命中用户勾选的搜索范围与全部空格分隔词条（AND 逻辑）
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
   * 根据当前会话模式与筛选条件重建活动题目序列并刷新视图
   */
  public rebuildFilteredList(options: RebuildListOptions = {}): void {
    this.cancelAutoJump();

    if (store.sessionMode === 'exam') {
      store.filteredQuestions = store.exam.questions;
      store.currentIndex = Math.min(store.currentIndex, Math.max(0, store.filteredQuestions.length - 1));
      Renderer.renderModeAndViewTabs();
      Renderer.renderCardGridFull();
      Renderer.renderQuestion();
      return;
    }

    const { qtype, gz, status, keyword, searchScopes } = store.filters;
    const tokens = tokenizeKeyword(keyword);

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

    if (store.sessionMode === 'random') {
      result = shuffle(result);
    }

    store.filteredQuestions = result;
    store.multiTempSet.clear();
    store.currentOptionView = [];
    store.currentOptionViewQid = null;

    let nextIdx = 0;
    if (options.preserveQuestionId) {
      const keepIdx = result.findIndex((q) => q.id === options.preserveQuestionId);
      if (keepIdx >= 0) nextIdx = keepIdx;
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
    Renderer.renderModeAndViewTabs();
    Renderer.renderCardGridFull();
    Renderer.renderQuestion();
  }

  /**
   * 更新任意筛选条件并即时刷新题目列表
   */
  public updateFilter(patch: {
    qtype?: string;
    gz?: string;
    status?: StatusFilter;
    keyword?: string;
    searchScopes?: SearchScopeKey[];
  }): void {
    const currentQid = store.getCurrentQuestion()?.id ?? null;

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
    this.rebuildFilteredList({ preserveQuestionId: currentQid });
  }

  /**
   * 重置全部常规筛选与关键词（保留搜索字段偏好）
   */
  public resetAllFilters(): void {
    store.filters.qtype = 'all';
    store.filters.gz = 'all';
    store.filters.status = 'all';
    store.filters.keyword = '';
    const searchInput = Renderer.getEl<HTMLInputElement>('searchInput');
    if (searchInput) searchInput.value = '';
    Renderer.renderDynamicFilters();
    this.rebuildFilteredList({ restoreLastSeq: true });
  }

  /* --------------------------------------------------------------------------
   * 三、切题导航、会话模式切换与「做题 ↔ 背题」无损切换
   * -------------------------------------------------------------------------- */

  /**
   * 跳转至活动列表指定索引并执行 O(1) 答题卡增量更新
   */
  public jumpTo(targetIndex: number): void {
    const list = store.filteredQuestions;
    if (list.length === 0) return;

    const safeIdx = Math.max(0, Math.min(list.length - 1, targetIndex));
    if (safeIdx === store.currentIndex && store.currentOptionViewQid === list[safeIdx]?.id) {
      return;
    }

    this.cancelAutoJump();
    const prevIdx = store.currentIndex;
    store.currentIndex = safeIdx;
    store.multiTempSet.clear();
    store.currentOptionView = [];
    store.currentOptionViewQid = null;

    const q = list[safeIdx];
    if (
      q &&
      store.sessionMode === 'seq' &&
      store.filters.qtype === 'all' &&
      store.filters.gz === 'all' &&
      store.filters.status === 'all' &&
      store.filters.keyword.trim() === ''
    ) {
      store.userState.lastSeqId = q.id;
      store.persistUserState();
    }

    Renderer.updateCardCell(prevIdx, false);
    Renderer.updateCardCell(safeIdx, true);
    Renderer.renderQuestion();
  }

  /**
   * 切换会话主模式（顺序 / 随机 / 模拟考试）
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

    const prevQid = store.getCurrentQuestion()?.id ?? null;
    this.stopExamTimer();
    store.exam.active = false;
    store.sessionMode = targetMode;

    Renderer.getEl('examBanner')?.classList.add('hidden');
    Renderer.renderModeAndViewTabs();

    this.rebuildFilteredList({
      preserveQuestionId: targetMode === 'seq' ? prevQid : null,
      restoreLastSeq: targetMode === 'seq' && !prevQid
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
        Renderer.updateCardCell(store.currentIndex, false);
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
      Renderer.updateCardCell(store.currentIndex, false);
      Renderer.renderQuestion();

      if (store.settings.autoNextOnCorrect && store.currentIndex < store.filteredQuestions.length - 1) {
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
   * 结算练习模式答案并实时落盘保存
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
    Renderer.updateCardCell(store.currentIndex, false);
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
    Renderer.updateCardCell(store.currentIndex, false);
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
    Renderer.updateCardCell(store.currentIndex, false);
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
    Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();
  }

  /* --------------------------------------------------------------------------
   * 五、高自由度多题型模拟考试组卷子系统
   * -------------------------------------------------------------------------- */

  /**
   * 获取指定来源池的候选题目集合
   */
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
    const { questions, okFiles, failedFiles } = await IOService.parseQuestionFiles(files);

    if (okFiles === 0) {
      FeedbackUI.toast(`导入失败：${failedFiles.join('；')}`, 'error', 4000);
      return;
    }

    store.allQuestions = normalizeQuestions([...store.allQuestions, ...questions]);
    const saved = await StorageService.saveBank(store.allQuestions);
    const netAdded = store.allQuestions.length - prevTotal;

    store.examTypeRules = {};

    Renderer.renderWorkspaceVisibility(true);
    Renderer.renderDynamicFilters();
    Renderer.renderStats();
    this.rebuildFilteredList({ restoreLastSeq: prevTotal === 0 });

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
        this.rebuildFilteredList();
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
    this.rebuildFilteredList();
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
    store.allQuestions = [];
    store.filteredQuestions = [];
    store.examTypeRules = {};
    store.sessionMode = 'seq';

    FeedbackUI.closeModal('settingsModal');
    Renderer.renderWorkspaceVisibility(false);
    FeedbackUI.toast('本地题库已清空', 'info');
  }
}

/** 导出全局核心业务控制器单例 */
export const Controller = new QuizBusinessController();

