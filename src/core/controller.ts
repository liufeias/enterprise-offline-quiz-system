/**
 * ============================================================================
 * 文件路径：src/core/controller.ts
 * 模块职责：核心业务流程控制器（刷题、自由背题切换、多维搜索、模拟组卷与数据操作）
 * ----------------------------------------------------------------------------
 * 核心能力保障：
 * 1. 做题记录全自动保存：每次答题、重做、收藏、编辑笔记、切换顺序位置均自动落盘。
 * 2. 自由多选搜索范围：支持同时按「题干 / 选项 / 官方解析 / AI解析 / 笔记」任意组合
 *    进行空格多词联合检索（所有关键词必须在所选范围内同时命中）。
 * 3. 做题模式 ↔ 背题模式无损切换：直接切换 viewMode 并局部重绘当前题目，严守当前
 *    题目索引与序列完全不变；同时保护未交卷的模拟考试不被误切背题。
 * 4. 自由度极高的模拟考试组卷：支持任选抽题池、勾选参与题型、切换「按题数 / 按比例」
 *    两种精确配额方式，实时倒计时与到时自动交卷，交卷后自动归集错题并出具分析报告。
 * 5. 纯净独立包底层权限守卫：当 store.isEmbeddedLocked === true 时，从方法入口彻底
 *    阻断导入 JSON、打包 HTML 与清空本地题库操作。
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
  /** 尝试尽量停留在指定题目 ID 上（用于筛选微调后保持用户阅读焦点） */
  preserveQuestionId?: string | null;
  /** 是否在顺序全库无筛选时恢复上次断点位置 */
  restoreLastSeq?: boolean;
}

class QuizBusinessController {
  /* --------------------------------------------------------------------------
   * 一、自动跳题定时器生命周期管理
   * -------------------------------------------------------------------------- */

  /**
   * 取消任何正在等待执行的「答对自动跳转下一题」定时任务
   */
  public cancelAutoJump(): void {
    if (store.autoJumpTimer !== null) {
      window.clearTimeout(store.autoJumpTimer);
      store.autoJumpTimer = null;
    }
    Renderer.getEl('autoJumpBar')?.classList.add('hidden');
  }

  /**
   * 回答正确后按用户配置延迟自动跳转至下一题
   */
  private scheduleAutoJumpOnCorrect(): void {
    this.cancelAutoJump();
    if (!store.settings.autoNextOnCorrect) return;
    if (store.sessionMode === 'exam' || store.viewMode === 'recite') return;

    if (store.currentIndex >= store.filteredQuestions.length - 1) {
      FeedbackUI.toast('🎉 已经是当前列表的最后一题！', 'success', 2000);
      return;
    }

    const delayMs = Math.max(200, Number(store.settings.autoNextDelay) || 800);
    const bar = Renderer.getEl('autoJumpBar');
    const txt = Renderer.getEl('autoJumpText');
    if (txt) {
      txt.textContent = `✅ 回答正确！${(delayMs / 1000).toFixed(1)} 秒后自动跳转下一题...`;
    }
    bar?.classList.remove('hidden');

    const expectedIdx = store.currentIndex;
    store.autoJumpTimer = window.setTimeout(() => {
      store.autoJumpTimer = null;
      bar?.classList.add('hidden');
      // 并发安全校验：仅当用户尚未手动切换走当前题时执行自动前进
      if (store.currentIndex === expectedIdx && expectedIdx < store.filteredQuestions.length - 1) {
        this.jumpTo(expectedIdx + 1);
      }
    }, delayMs);
  }

  /* --------------------------------------------------------------------------
   * 二、多维筛选与自由字段范围检索引擎
   * -------------------------------------------------------------------------- */

  /**
   * 校验单道题目是否满足「多词 + 自由勾选搜索范围」条件
   * 规则：用户用空格输入的每一个关键词，都必须在已勾选的至少一个字段中出现（AND 逻辑）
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
   * 根据当前会话模式与组合筛选条件重建活动题目列表并渲染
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

    // 决定重建后的落点索引：优先保持指定题目 -> 其次恢复顺序断点 -> 默认第 1 题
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
   * 设置筛选条件并立即刷新列表（若当前题仍在结果中则尽量维持焦点）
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
   * 重置所有常规筛选条件与搜索框（保留用户偏好的搜索字段勾选）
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
   * 跳转至活动列表中的指定索引，自动记录顺序刷题断点并执行 O(1) 答题卡增量刷新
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

    // 顺序全库无筛选状态下，自动保存断点位置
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
   * 切换会话主模式（顺序刷题 / 随机刷题 / 模拟考试）
   */
  public async switchSessionMode(targetMode: SessionMode): Promise<void> {
    if (targetMode === 'exam') {
      this.openExamConfigModal();
      return;
    }

    if (store.sessionMode === 'exam' && store.exam.active && !store.exam.submitted) {
      const ok = await FeedbackUI.confirm({
        title: '退出模拟考试',
        message: '当前模拟考试尚未交卷，退出后本次临时答卷将不会被计分保存，确定退出吗？',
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
   * 自由切换「做题模式」与「背题模式」
   * 核心保证：严格不改动 filteredQuestions 序列与 currentIndex，当前屏幕显示的题目 100% 不变！
   */
  public switchViewMode(targetView: StudyViewMode): void {
    if (store.viewMode === targetView) return;

    // 模拟考试尚未交卷前禁止切入背题模式，防止误触泄露答案破坏考试真实性
    if (store.sessionMode === 'exam' && !store.exam.submitted && targetView === 'recite') {
      FeedbackUI.toast('模拟考试答题期间不可开启背题模式，交卷后可直接查看全部答案与解析', 'warning', 2800);
      return;
    }

    this.cancelAutoJump();
    store.viewMode = targetView;
    store.multiTempSet.clear();
    // 切换视图时重置当前题选项乱序视图，保证背题模式与标准解析选项字母完全对应
    store.currentOptionView = [];
    store.currentOptionViewQid = null;

    Renderer.renderModeAndViewTabs();
    Renderer.renderQuestion();
    FeedbackUI.toast(
      targetView === 'recite' ? '📖 已切换至背题模式（当前题目保持不变）' : '✏️ 已切换至做题模式（当前题目保持不变）',
      'info',
      1500
    );
  }

  /**
   * 一键在「做题模式」与「背题模式」之间反转（供快捷键 B 与移动端快捷按钮调用）
   */
  public toggleViewMode(): void {
    const nextView: StudyViewMode = store.viewMode === 'practice' ? 'recite' : 'practice';
    this.switchViewMode(nextView);
  }

  /* --------------------------------------------------------------------------
   * 四、作答判题、重做、收藏与个人笔记（全自动实时保存）
   * -------------------------------------------------------------------------- */

  /**
   * 处理用户点击选项或键盘选答
   * @param optKey 选项逻辑键（单选/多选为 A~F，判断为 正确/错误）
   */
  public handleOptionSelect(optKey: string): void {
    const q = store.getCurrentQuestion();
    if (!q) return;

    // 背题模式下选项只读展示
    if (store.viewMode === 'recite') return;
    // 已交卷的模拟考试只读复盘
    if (store.sessionMode === 'exam' && store.exam.submitted) return;
    // 普通练习模式下已答题目防止误触覆盖（如需重刷请点「重做」）
    if (store.sessionMode !== 'exam' && store.userState.records[q.id]) return;

    // 多选题处理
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

    // 单选与判断题：模拟考试模式
    if (store.sessionMode === 'exam') {
      store.exam.answers[q.id] = optKey;
      Renderer.updateCardCell(store.currentIndex, false);
      Renderer.renderQuestion();

      // 考试模式下若用户开启了自动跳题，单选/判断作答后自动丝滑切至下一题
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

    // 单选与判断题：普通练习模式即时判题并自动保存
    this.commitPracticeAnswer(q, optKey);
  }

  /**
   * 提交多选题已选答案
   */
  public confirmMultiChoice(): void {
    const q = store.getCurrentQuestion();
    if (!q || !q.isMulti) return;
    if (store.multiTempSet.size === 0) {
      FeedbackUI.toast('请先至少勾选一个选项再提交', 'warning', 1800);
      return;
    }
    const userAns = Array.from(store.multiTempSet).sort().join('');
    store.multiTempSet.clear();
    this.commitPracticeAnswer(q, userAns);
  }

  /**
   * 结算练习模式答案：更新连对、错题本、自动落盘、局部重绘与调度自动跳题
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
        FeedbackUI.toast('本题已答对，自动移出错题本', 'success', 1600);
      }
    } else {
      store.userState.currentStreak = 0;
      store.wrongSet.add(q.id);
    }

    // 自动保存做题记录
    store.persistUserState();
    Renderer.renderStats();
    Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();

    if (isCorrect) {
      this.scheduleAutoJumpOnCorrect();
    }
  }

  /**
   * 清除当前单题作答记录并立刻重做（自动同步保存）
   */
  public redoCurrentQuestion(): void {
    const q = store.getCurrentQuestion();
    if (!q || store.sessionMode === 'exam') return;

    this.cancelAutoJump();
    delete store.userState.records[q.id];
    store.multiTempSet.clear();
    // 若当前在背题模式点重做，自动切回做题模式方便作答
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
   * 切换当前题目收藏状态并自动保存
   */
  public toggleFavorite(): void {
    const q = store.getCurrentQuestion();
    if (!q) return;

    if (store.favSet.has(q.id)) {
      store.favSet.delete(q.id);
      FeedbackUI.toast('已取消收藏', 'info', 1400);
    } else {
      store.favSet.add(q.id);
      FeedbackUI.toast('已加入收藏夹 ★', 'success', 1400);
    }

    store.persistUserState();
    Renderer.renderStats();
    Renderer.updateCardCell(store.currentIndex, false);
    Renderer.renderQuestion();
  }

  /**
   * 打开或收起本题个人笔记编辑器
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
   * 保存当前题目个人笔记并自动持久化
   */
  public saveCurrentNote(): void {
    const q = store.getCurrentQuestion();
    const textarea = Renderer.getEl<HTMLTextAreaElement>('noteTextarea');
    if (!q || !textarea) return;

    const text = textarea.value.trim();
    if (text) {
      store.userState.notes[q.id] = text;
      FeedbackUI.toast('个人笔记已自动保存', 'success', 1500);
    } else {
      delete store.userState.notes[q.id];
      FeedbackUI.toast('已清空本题笔记', 'info', 1500);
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
   * 按指定来源池筛选模拟考试候选题目集合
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

  /**
   * 打开模拟考试组卷配置弹窗，并动态刷新当前抽题池各题型库存
   */
  public openExamConfigModal(): void {
    if (store.allQuestions.length === 0) {
      FeedbackUI.toast('当前尚未加载题库', 'warning');
      return;
    }
    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.renderExamAllocationUI(pool);
    FeedbackUI.openModal('examConfigModal');
  }

  /**
   * 切换组卷配额方式（按题数 / 按比例）
   */
  public setExamAllocMode(mode: ExamAllocMode): void {
    store.examAllocMode = mode;
    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.renderExamAllocationUI(pool);
  }

  /**
   * 响应抽题来源池下拉变更，实时重算各题型可用库存
   */
  public refreshExamAllocForScope(): void {
    const pool = this.getExamCandidatePool(Renderer.getSelectedExamScope());
    Renderer.renderExamAllocationUI(pool);
  }

  /**
   * 响应某题型勾选或数值变化，更新规则并实时刷新预计抽题总数
   */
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

  /**
   * 按用户自由配置的题型与数量/比例精确抽卷并启动模拟考试
   */
  public startMockExam(): void {
    const scope = Renderer.getSelectedExamScope();
    const pool = this.getExamCandidatePool(scope);
    const allocation = Renderer.updateExamAllocSummary(pool);

    // 按题型分组并在各自题型池内无偏洗牌抽取精确数量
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
      const drawn = shuffle(bucket).slice(0, Math.min(targetCount, bucket.length));
      paper.push(...drawn);
    });

    if (paper.length === 0) {
      FeedbackUI.toast('抽题总数为 0，请检查已勾选的题型和数量/比例设置', 'warning', 2800);
      return;
    }

    const durationInput = Renderer.getEl<HTMLInputElement>('examDurationInput');
    const passInput = Renderer.getEl<HTMLInputElement>('examPassScoreInput');
    const durationMin = Math.max(0, parseInt(durationInput?.value || '90', 10) || 0);
    const passScore = Math.max(1, Math.min(100, parseInt(passInput?.value || '80', 10) || 80));

    this.stopExamTimer();
    this.cancelAutoJump();

    store.sessionMode = 'exam';
    // 开始模拟考试时强制切回做题视图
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
      statusText.textContent = `📝 模拟考试进行中（共 ${paper.length} 题，${passScore} 分及格）`;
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
    FeedbackUI.toast(`模拟试卷生成完毕（共 ${paper.length} 题），祝考试顺利！`, 'success', 2600);
  }

  /**
   * 停止考试倒计时定时器
   */
  public stopExamTimer(): void {
    if (store.exam.timerHandle !== null) {
      window.clearInterval(store.exam.timerHandle);
      store.exam.timerHandle = null;
    }
  }

  /**
   * 交卷评分、自动同步错题与做题记录并弹出成绩报告
   */
  public async submitMockExam(isTimeout = false): Promise<void> {
    if (!store.exam.active || store.exam.submitted) return;

    const total = store.exam.questions.length;
    const answeredCount = Object.values(store.exam.answers).filter((v) => v.trim().length > 0).length;

    if (!isTimeout && answeredCount < total) {
      const ok = await FeedbackUI.confirm({
        title: '确认提前交卷',
        message: `您还有 ${total - answeredCount} 道题目未作答，确定现在交卷评分吗？`,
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

      // 自动合并写入长期学习记录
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
      statusText.innerHTML = `${passed ? '🎉 考试合格' : '📌 暂未及格'}！得分 <strong>${score} 分</strong>（对 ${totalCorrect}/${total} 题）`;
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

  /**
   * 交卷后一键仅复盘本次模拟考中的错题
   */
  public reviewExamWrongOnly(): void {
    const wrongList = store.exam.questions.filter(
      (q) => (store.exam.answers[q.id] || '') !== q.answer
    );
    if (wrongList.length === 0) {
      FeedbackUI.toast('🎉 本次模拟考试全部答对，没有错题！', 'success');
      FeedbackUI.closeModal('examReportModal');
      return;
    }

    store.exam.questions = wrongList;
    store.currentIndex = 0;
    FeedbackUI.closeModal('examReportModal');
    this.rebuildFilteredList();
    FeedbackUI.toast(`已切入本次错题复盘（共 ${wrongList.length} 题）`, 'info');
  }

  /* --------------------------------------------------------------------------
   * 六、题库导入合并、纯净独立包打包、进度备份与清理
   * -------------------------------------------------------------------------- */

  /**
   * 导入并自动合并去重一个或多个 JSON 题库文件
   */
  public async importQuestionFiles(files: FileList | null): Promise<void> {
    if (store.isEmbeddedLocked) {
      FeedbackUI.toast('当前为内嵌题库纯净版，不支持导入或修改题库', 'warning');
      return;
    }
    if (!files || files.length === 0) return;

    const prevTotal = store.allQuestions.length;
    const { questions, okFiles, failedFiles } = await IOService.parseQuestionFiles(files);

    if (okFiles === 0) {
      FeedbackUI.toast(`导入失败：${failedFiles.join('；')}`, 'error', 4200);
      return;
    }

    // 将历史已加载题库与新导入文件合并后统一标准化并按 ID 去重
    store.allQuestions = normalizeQuestions([...store.allQuestions, ...questions]);
    const saved = await StorageService.saveBank(store.allQuestions);
    const netAdded = store.allQuestions.length - prevTotal;

    // 题库变更后清空旧模拟组卷缓存规则以便重新按新题型初始化
    store.examTypeRules = {};

    Renderer.renderWorkspaceVisibility(true);
    Renderer.renderDynamicFilters();
    Renderer.renderStats();
    this.rebuildFilteredList({ restoreLastSeq: prevTotal === 0 });

    if (failedFiles.length > 0) {
      FeedbackUI.toast(
        `成功导入 ${okFiles} 个文件（当前共 ${store.allQuestions.length} 题），失败：${failedFiles.join('，')}`,
        'warning',
        4500
      );
    } else if (!saved) {
      FeedbackUI.toast(
        `已载入 ${store.allQuestions.length} 题（本地存储受限，建议点击“打包独立HTML”离线保存）`,
        'warning',
        4000
      );
    } else {
      FeedbackUI.toast(
        `导入成功！净新增 ${netAdded} 题，当前题库共 ${store.allQuestions.length} 题`,
        'success',
        3000
      );
    }
  }

  /**
   * 打包生成无导入/合并/再打包功能的纯净独立离线 HTML
   */
  public async packStandaloneHtml(): Promise<void> {
    const res = await IOService.exportStandaloneHtml(
      store.allQuestions,
      store.settings,
      store.isEmbeddedLocked
    );
    FeedbackUI.toast(res.message, res.level, res.ok ? 3600 : 4800);
  }

  /**
   * 导出做题进度与笔记备份
   */
  public exportProgress(): void {
    IOService.exportProgressBackup(store.userState, store.settings);
    FeedbackUI.toast('做题进度、错题本与笔记备份文件已下载', 'success');
  }

  /**
   * 恢复进度与笔记备份文件
   */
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
      FeedbackUI.toast('刷题进度、错题本与笔记已成功恢复！', 'success');
    } catch {
      FeedbackUI.toast('进度备份文件格式无效，请确认是否选择了正确的备份 JSON', 'error');
    }
  }

  /**
   * 导出错题本为可打印讲义
   */
  public exportWrongBookTxt(): void {
    const exportedCount = IOService.exportWrongBookText(
      store.allQuestions,
      store.wrongSet,
      store.userState.notes
    );
    if (exportedCount === 0) {
      FeedbackUI.toast('当前错题本为空，暂无错题可导出', 'info');
    } else {
      FeedbackUI.toast(`已导出 ${exportedCount} 道错题打印复习讲义`, 'success');
    }
  }

  /**
   * 清空做题记录与错题本（保留收藏与笔记）
   */
  public async resetPracticeRecords(): Promise<void> {
    const ok = await FeedbackUI.confirm({
      title: '清空做题记录',
      message: '确定要清空所有历史作答记录、连对计数和错题本吗？（个人收藏夹与学习笔记将被保留）',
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

  /**
   * 清空本地缓存的题库（纯净独立版禁止此操作）
   */
  public async clearLocalBank(): Promise<void> {
    if (store.isEmbeddedLocked) {
      FeedbackUI.toast('内嵌题库纯净版不支持清空题库', 'warning');
      return;
    }
    const ok = await FeedbackUI.confirm({
      title: '清空本地缓存题库',
      message: '确定要彻底删除浏览器中缓存的题库数据吗？删除后需要重新导入 JSON 文件才能刷题。',
      confirmText: '彻底清空',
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
    FeedbackUI.toast('本地缓存题库已清空', 'info');
  }
}

/** 导出全局核心业务控制器单例 */
export const Controller = new QuizBusinessController();

