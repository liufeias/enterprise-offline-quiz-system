/**
 * ============================================================================
 * 文件路径：src/core/store.ts
 * 模块职责：集中式应用状态仓库、O(1) 题目索引与稳定随机序列管理中心
 * ----------------------------------------------------------------------------
 * 核心架构升级与生产级保证：
 * 1. 解耦「右侧当前题目（activeQuestionId）」与「左侧筛选/检索列表（filteredQuestions）」：
 *    - 调整搜索范围或输入/清空搜索关键词时，仅刷新左侧检索结果列表与关键词高亮，
 *      右侧当前展示的题目、选项排列及多选临时勾选均严格保持不动。
 *    - 通过 questionById（Map）实现 O(1) 级题目主键读取，通过 questionOrderIndex
 *      保留每道题在全库中的原始序号，即便当前题暂不在检索结果内也能准确展示题号。
 * 2. 稳定随机顺序映射（randomOrderMap）：
 *    - 随机顺序仅在用户「明确触发随机模式」时通过 regenerateRandomOrder() 重新洗牌；
 *    - 随机模式下的任何筛选、检索或范围调整均沿用既定随机顺序，杜绝误触发洗牌切题。
 * 3. 无感实时自动保存：
 *    - 每次答题、收藏、记笔记、重做或断点更新均立即写盘并触发 IndexedDB 异步双写，
 *      配合顶栏状态圆点反馈落盘结果。
 * 4. 纯净独立包运行期权限锁定：
 *    - 当检测到 window.__EMBEDDED_LOCKED__ === true 且内嵌题库非空时，置位只读标志
 *      isEmbeddedLocked，从状态层彻底阻断导入 JSON、清空题库与二次打包操作。
 * ============================================================================
 */

import type {
  ExamAllocMode,
  ExamSessionState,
  ExamTypeRule,
  FilterCriteria,
  NormalizedQuestion,
  OptionViewItem,
  SessionMode,
  StudyViewMode,
  UserProgressState,
  UserSettings
} from '../types/quiz';
import { StorageService } from '../services/storage';
import { shuffle } from '../utils/helpers';

/** 自动保存状态通知回调类型定义 */
export type SaveStatusListener = (status: 'saving' | 'saved' | 'error', label: string) => void;

class QuizAppStore {
  /** 是否运行于「带内嵌题库的纯净独立版 HTML」（true 时从底层禁止导入、合并、清空题库与再打包） */
  public readonly isEmbeddedLocked: boolean;

  /** 清洗去重后的完整标准化题库数组 */
  public allQuestions: NormalizedQuestion[] = [];

  /** O(1) 主键到题目实体的高速映射表（支撑当前题与左侧检索列表解耦） */
  public questionById: Map<string, NormalizedQuestion> = new Map();

  /** O(1) 题目 ID 到全库 0-based 原始序号的映射表 */
  public questionOrderIndex: Map<string, number> = new Map();

  /** 当前模式与多维筛选/检索条件下的左侧活动题目序列 */
  public filteredQuestions: NormalizedQuestion[] = [];

  /** 右侧工作台当前锁定展示的题目唯一 ID（与左侧检索列表解耦，不受搜索波动影响） */
  public activeQuestionId: string | null = null;

  /**
   * 当前右侧题目在左侧 filteredQuestions 中的索引位置：
   * - >= 0 表示当前题目位于左侧列表中；
   * - -1 表示当前题目暂时不在当前搜索/检索结果中，但右侧依然保持稳定展示。
   */
  public currentIndex = -1;

  /**
   * 稳定随机排序权重映射表（questionId -> 随机序列排名）：
   * 仅当用户明确点击/触发「随机」模式时重新生成，避免检索或筛选期间误洗牌。
   */
  public randomOrderMap: Map<string, number> = new Map();

  /** 会话主模式：顺序刷题（seq） / 随机刷题（random） / 模拟考试（exam） */
  public sessionMode: SessionMode = 'seq';

  /** 独立视图模式：做题模式（practice） / 背题模式（recite），互相切换绝不改变当前题目 */
  public viewMode: StudyViewMode = 'practice';

  /** 左侧多维组合筛选与自由搜索范围条件 */
  public filters: FilterCriteria;

  /** 用户持久化系统偏好设置 */
  public settings: UserSettings;

  /** 用户持久化做题进度、错题、收藏、连对与笔记 */
  public userState: UserProgressState;

  /** O(1) 错题本与收藏夹高速查询集合 */
  public wrongSet: Set<string> = new Set();
  public favSet: Set<string> = new Set();

  /** 多选题尚未提交前的临时勾选集合 */
  public multiTempSet: Set<string> = new Set();

  /** 当前题目选项视觉排列缓存（用于选项乱序时保证画面展示与快捷键映射完全一致） */
  public currentOptionView: OptionViewItem[] = [];
  public currentOptionViewQid: string | null = null;

  /** 「答对自动跳转下一题」定时任务句柄 */
  public autoJumpTimer: number | null = null;

  /** 模拟考试实时会话状态 */
  public exam: ExamSessionState = {
    active: false,
    submitted: false,
    questions: [],
    answers: {},
    durationSec: 0,
    remainingSec: 0,
    startedAt: 0,
    passScore: 80,
    timerHandle: null
  };

  /** 模拟考试组卷配额方式记忆：按精确题数（count）或按比例权重（ratio） */
  public examAllocMode: ExamAllocMode = 'count';

  /** 模拟考试各题型勾选与配额规则记忆映射 */
  public examTypeRules: Record<string, ExamTypeRule> = {};

  /** 脏数据标记（用于页面切后台或卸载前的兜底强制刷盘） */
  private dirtyUserState = false;

  /** 顶栏自动保存指示器状态监听器 */
  private saveStatusListener: SaveStatusListener | null = null;

  constructor() {
    this.isEmbeddedLocked = Boolean(
      window.__EMBEDDED_LOCKED__ === true &&
        Array.isArray(window.__EMBEDDED_QUESTIONS__) &&
        window.__EMBEDDED_QUESTIONS__.length > 0
    );

    this.settings = StorageService.loadSettings();
    this.userState = StorageService.loadUserStateSync();
    this.syncSetsFromUserState();

    this.filters = {
      qtype: 'all',
      gz: 'all',
      status: 'all',
      keyword: '',
      searchScopes: [...this.settings.searchScopes]
    };
  }

  /**
   * 统一更新全量题库并同步维护所有 O(1) 主键与序号索引
   * @param questions 标准化后的完整题目数组
   */
  public setQuestions(questions: NormalizedQuestion[]): void {
    this.allQuestions = questions;
    this.questionById.clear();
    this.questionOrderIndex.clear();

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      this.questionById.set(q.id, q);
      this.questionOrderIndex.set(q.id, i);
    }

    // 若已存在随机序列，为新合并进来的题目补充末尾随机排名，同时移除已不存在的旧 ID
    if (this.randomOrderMap.size > 0) {
      let maxRank = -1;
      for (const [qid, rank] of Array.from(this.randomOrderMap.entries())) {
        if (!this.questionById.has(qid)) {
          this.randomOrderMap.delete(qid);
        } else if (rank > maxRank) {
          maxRank = rank;
        }
      }
      const newlyAdded = questions.filter((q) => !this.randomOrderMap.has(q.id));
      if (newlyAdded.length > 0) {
        const shuffledNew = shuffle(newlyAdded);
        shuffledNew.forEach((q) => {
          maxRank += 1;
          this.randomOrderMap.set(q.id, maxRank);
        });
      }
    }

    // 若原锁定题目已被清空移出题库，重置 activeQuestionId
    if (this.activeQuestionId && !this.questionById.has(this.activeQuestionId)) {
      this.activeQuestionId = null;
      this.currentIndex = -1;
    }
  }

  /**
   * 生成全新的全库无偏随机排序映射表（仅在用户明确触发「随机」模式时调用）
   */
  public regenerateRandomOrder(): void {
    this.randomOrderMap.clear();
    const shuffled = shuffle(this.allQuestions);
    for (let i = 0; i < shuffled.length; i++) {
      this.randomOrderMap.set(shuffled[i].id, i);
    }
  }

  /**
   * 确保全库内每道题都具备稳定的随机排序权重（若尚未初始化则生成一次，已有则不重排）
   */
  public ensureRandomOrder(): void {
    if (this.randomOrderMap.size === 0 && this.allQuestions.length > 0) {
      this.regenerateRandomOrder();
      return;
    }
    let nextRank = this.randomOrderMap.size;
    for (let i = 0; i < this.allQuestions.length; i++) {
      const qid = this.allQuestions[i].id;
      if (!this.randomOrderMap.has(qid)) {
        this.randomOrderMap.set(qid, nextRank);
        nextRank += 1;
      }
    }
  }

  /**
   * 在当前左侧 filteredQuestions 中查找右侧锁定题目（activeQuestionId）的索引
   * @returns 命中返回 0-based 索引，不在列表中返回 -1
   */
  public findActiveIndexInFiltered(): number {
    if (!this.activeQuestionId) return -1;
    for (let i = 0; i < this.filteredQuestions.length; i++) {
      if (this.filteredQuestions[i].id === this.activeQuestionId) {
        return i;
      }
    }
    return -1;
  }

  /**
   * 获取当前锁定题目在全库中的 1-based 原始序号（用于当前题不在检索列表时提供清晰题号）
   */
  public getActiveQuestionGlobalNumber(): number {
    if (!this.activeQuestionId) return 1;
    const rawIdx = this.questionOrderIndex.get(this.activeQuestionId);
    return rawIdx !== undefined ? rawIdx + 1 : 1;
  }

  /**
   * 安全获取右侧工作台当前正在展示的题目实体
   * 优先通过 activeQuestionId 从主键映射中 O(1) 读取，保证与左侧检索列表彻底解耦
   */
  public getCurrentQuestion(): NormalizedQuestion | null {
    if (this.sessionMode === 'exam') {
      if (this.currentIndex >= 0 && this.currentIndex < this.exam.questions.length) {
        return this.exam.questions[this.currentIndex];
      }
      if (this.activeQuestionId) {
        return this.exam.questions.find((q) => q.id === this.activeQuestionId) ?? null;
      }
      return null;
    }

    if (this.activeQuestionId) {
      const found = this.questionById.get(this.activeQuestionId);
      if (found) return found;
    }

    if (this.currentIndex >= 0 && this.currentIndex < this.filteredQuestions.length) {
      return this.filteredQuestions[this.currentIndex];
    }

    return null;
  }

  /**
   * 绑定顶栏自动保存状态监听回调
   */
  public setSaveStatusListener(listener: SaveStatusListener): void {
    this.saveStatusListener = listener;
  }

  /**
   * 将持久化数组同步构建为 O(1) 查询 Set
   */
  public syncSetsFromUserState(): void {
    this.wrongSet = new Set(this.userState.wrongIds.map(String));
    this.favSet = new Set(this.userState.favIds.map(String));
  }

  /**
   * 自动持久化用户学习进度（同步写入 localStorage + 异步双写 IndexedDB 镜像）
   */
  public persistUserState(): void {
    this.userState.wrongIds = Array.from(this.wrongSet);
    this.userState.favIds = Array.from(this.favSet);
    this.userState.lastModifiedAt = Date.now();
    this.dirtyUserState = true;

    this.saveStatusListener?.('saving', '保存中');
    const saved = StorageService.saveUserState(this.userState);

    if (saved) {
      this.dirtyUserState = false;
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      this.saveStatusListener?.('saved', `已保存 ${timeStr}`);
    } else {
      this.saveStatusListener?.('error', '存储受限');
    }
  }

  /**
   * 在浏览器切换标签页、最小化或关闭页面前兜底刷盘，杜绝未落盘数据丢失
   */
  public flushPendingSave(): void {
    if (!this.dirtyUserState) return;
    StorageService.saveUserState(this.userState);
    this.dirtyUserState = false;
  }

  /**
   * 持久化系统偏好设置（主题、字号、自动跳转开关与延迟、搜索范围等）
   */
  public persistSettings(): void {
    StorageService.saveSettings(this.settings);
  }

  /**
   * 统计指定题池内各题型的数量分布（保持插入顺序）
   */
  public getQuestionTypeCounts(
    pool: readonly NormalizedQuestion[] = this.allQuestions
  ): Map<string, number> {
    const counts = new Map<string, number>();
    for (let i = 0; i < pool.length; i++) {
      const qtype = pool[i].qtype;
      counts.set(qtype, (counts.get(qtype) || 0) + 1);
    }
    return counts;
  }

  /**
   * 统计全库内各工种/专业分类的数量分布
   */
  public getGzCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (let i = 0; i < this.allQuestions.length; i++) {
      const gz = this.allQuestions[i].gz;
      counts.set(gz, (counts.get(gz) || 0) + 1);
    }
    return counts;
  }
}

/** 导出全局唯一状态仓库单例 */
export const store = new QuizAppStore();

