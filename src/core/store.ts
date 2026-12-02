/**
 * ============================================================================
 * 文件路径：src/core/store.ts
 * 模块职责：集中式应用状态仓库与自动保存调度中心
 * ----------------------------------------------------------------------------
 * 核心架构与生产级保证：
 * 1. 单一可信数据源（Single Source of Truth）：集中托管全量题库、筛选结果序列、
 *    会话主模式（顺序/随机/模拟考）、独立视图模式（做题/背题）、模拟组卷规则及
 *    实时考试会话，避免多模块间状态漂移。
 * 2. 高性能索引结构：内置 O(1) 错题与收藏 Set（wrongSet / favSet），支撑数千题
 *    规模下的即时筛选、状态切换与答题卡局部增量刷新。
 * 3. 无感实时自动保存：每次答题、收藏、记笔记、重做或断点变动均立即落盘并回传
 *    纯文本保存状态，配合顶栏独立状态圆点指示器展示，界面克制清晰。
 * 4. 纯净独立包运行期锁定：当检测到 window.__EMBEDDED_LOCKED__ === true 且内嵌
 *    题库有效时，强制置位只读标志 isEmbeddedLocked，从数据层彻底阻断导入与二次打包。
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

/** 自动保存状态通知回调类型定义 */
export type SaveStatusListener = (status: 'saving' | 'saved' | 'error', label: string) => void;

class QuizAppStore {
  /** 是否运行于「带内嵌题库的纯净独立版 HTML」（true 时从底层禁止导入、合并、清空题库与再打包） */
  public readonly isEmbeddedLocked: boolean;

  /** 清洗去重后的完整标准化题库数组 */
  public allQuestions: NormalizedQuestion[] = [];

  /** 当前会话模式与多维筛选条件下的活动题目序列 */
  public filteredQuestions: NormalizedQuestion[] = [];

  /** 当前展示题目在 filteredQuestions 中的有效索引 */
  public currentIndex = 0;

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
   * 安全获取当前正在展示的题目对象（空列表或越界时返回 null）
   */
  public getCurrentQuestion(): NormalizedQuestion | null {
    return this.filteredQuestions[this.currentIndex] ?? null;
  }

  /**
   * 自动持久化用户学习进度（同步写入 localStorage + 异步双写 IndexedDB 镜像）
   * 说明：配合顶栏独立圆点样式，此处只传递精简纯文本状态标签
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
   * 持久化系统偏好设置（主题、字号、自动跳题开关与延迟、搜索范围等）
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

