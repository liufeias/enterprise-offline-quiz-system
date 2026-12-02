/**
 * ============================================================================
 * 文件路径：src/core/store.ts
 * 模块职责：集中式应用状态仓库与自动保存调度中心
 * ----------------------------------------------------------------------------
 * 核心职责：
 * 1. 维护全量题库、当前活动筛选列表、顺序/随机/考试会话模式以及独立的
 *    「做题模式 / 背题模式」视图状态（保证切背题绝不丢失当前题目）。
 * 2. 内置 O(1) 查询集合（wrongSet / favSet），加速大题库筛选与答题卡渲染。
 * 3. 提供带状态回传的自动保存机制（含页面隐藏/关闭前的强制刷盘保护）。
 * 4. 暴露 isEmbeddedLocked 标志：当运行于「带题库独立打包 HTML」时，
 *    从逻辑底层彻底锁死 JSON 导入与二次打包能力。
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

/** 自动保存状态通知回调签名 */
export type SaveStatusListener = (status: 'saving' | 'saved' | 'error', label: string) => void;

class QuizAppStore {
  /** 是否为「带内嵌题库的锁定分发版 HTML」（为 true 时禁用导入、合并与再次打包） */
  public readonly isEmbeddedLocked: boolean;

  /** 完整标准化题库数组 */
  public allQuestions: NormalizedQuestion[] = [];

  /** 当前模式与筛选条件下的活动题目序列 */
  public filteredQuestions: NormalizedQuestion[] = [];

  /** 当前展示题目在 filteredQuestions 中的索引 */
  public currentIndex = 0;

  /** 会话主模式：顺序刷题 / 随机刷题 / 模拟考试 */
  public sessionMode: SessionMode = 'seq';

  /** 独立视图模式：做题模式（practice）/ 背题模式（recite），切换不改变当前题 */
  public viewMode: StudyViewMode = 'practice';

  /** 多维度筛选与自由检索范围条件 */
  public filters: FilterCriteria;

  /** 用户持久化偏好设置 */
  public settings: UserSettings;

  /** 用户持久化做题进度 */
  public userState: UserProgressState;

  /** O(1) 错题与收藏高速索引集合 */
  public wrongSet: Set<string> = new Set();
  public favSet: Set<string> = new Set();

  /** 多选题未提交前的临时勾选集合 */
  public multiTempSet: Set<string> = new Set();

  /** 当前题目的选项视觉视图缓存（用于乱序选项模式下保持渲染与快捷键映射稳定） */
  public currentOptionView: OptionViewItem[] = [];
  public currentOptionViewQid: string | null = null;

  /** 「答对自动下一题」定时器句柄 */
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

  /** 模拟考试组卷配置记忆：按题数 or 按比例 */
  public examAllocMode: ExamAllocMode = 'count';

  /** 模拟考试各题型配置规则记忆映射表 */
  public examTypeRules: Record<string, ExamTypeRule> = {};

  /** 延迟刷盘标记与状态监听器 */
  private dirtyUserState = false;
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
   * 注册顶部导航栏「自动保存状态指示器」回调
   */
  public setSaveStatusListener(listener: SaveStatusListener): void {
    this.saveStatusListener = listener;
  }

  /**
   * 同步数组结构到 O(1) Set 索引
   */
  public syncSetsFromUserState(): void {
    this.wrongSet = new Set(this.userState.wrongIds.map(String));
    this.favSet = new Set(this.userState.favIds.map(String));
  }

  /**
   * 获取当前正在浏览的题目实体（无题返回 null）
   */
  public getCurrentQuestion(): NormalizedQuestion | null {
    return this.filteredQuestions[this.currentIndex] ?? null;
  }

  /**
   * 自动保存用户做题进度、错题本、收藏与笔记
   * 说明：每次关键变更立即执行同步写盘并触发 IndexedDB 异步镜像，确保刷新/断电零丢失
   */
  public persistUserState(): void {
    this.userState.wrongIds = Array.from(this.wrongSet);
    this.userState.favIds = Array.from(this.favSet);
    this.userState.lastModifiedAt = Date.now();
    this.dirtyUserState = true;

    this.saveStatusListener?.('saving', '● 正在自动保存...');
    const ok = StorageService.saveUserState(this.userState);
    if (ok) {
      this.dirtyUserState = false;
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      this.saveStatusListener?.('saved', `● 已自动保存 ${timeStr}`);
    } else {
      this.saveStatusListener?.('error', '● 本地存储受限');
    }
  }

  /**
   * 在浏览器切换标签页或关闭页面前兜底刷盘
   */
  public flushPendingSave(): void {
    if (this.dirtyUserState) {
      StorageService.saveUserState(this.userState);
      this.dirtyUserState = false;
    }
  }

  /**
   * 持久化系统偏好设置
   */
  public persistSettings(): void {
    StorageService.saveSettings(this.settings);
  }

  /**
   * 统计指定题池内各题型分布数量
   */
  public getQuestionTypeCounts(pool: readonly NormalizedQuestion[] = this.allQuestions): Map<string, number> {
    const map = new Map<string, number>();
    for (let i = 0; i < pool.length; i++) {
      const t = pool[i].qtype;
      map.set(t, (map.get(t) || 0) + 1);
    }
    return map;
  }

  /**
   * 统计全库各工种/专业分类分布数量
   */
  public getGzCounts(): Map<string, number> {
    const map = new Map<string, number>();
    for (let i = 0; i < this.allQuestions.length; i++) {
      const g = this.allQuestions[i].gz;
      map.set(g, (map.get(g) || 0) + 1);
    }
    return map;
  }
}

/** 导出全局唯一状态仓库实例 */
export const store = new QuizAppStore();

