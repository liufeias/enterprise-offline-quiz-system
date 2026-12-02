/**
 * ============================================================================
 * 文件路径：src/types/quiz.ts
 * 模块职责：全局强类型领域模型定义（严格 TypeScript 契约）
 * ----------------------------------------------------------------------------
 * 集中声明题库实体、用户进度、搜索作用域、模拟考试多题型配额配置、
 * 系统偏好设置及全局内嵌数据窗口契约，杜绝隐式 any 与字段拼写隐患。
 * ============================================================================
 */

/** 视觉主题类型 */
export type ThemeMode = 'light' | 'sepia' | 'dark';

/** 阅读字号档位 */
export type FontSizeLevel = 'sm' | 'md' | 'lg' | 'xl';

/** 刷题序列与会话模式 */
export type SessionMode = 'seq' | 'random' | 'exam';

/** 视图展示模式：做题模式（隐藏答案自主作答）与背题模式（直出答案与解析） */
export type StudyViewMode = 'practice' | 'recite';

/** 做题状态筛选维度 */
export type StatusFilter = 'all' | 'unanswered' | 'wrong' | 'correct' | 'fav' | 'note';

/** 可自由勾选组合的搜索字段枚举 */
export type SearchScopeKey = 'stem' | 'options' | 'analysis' | 'analysisAi' | 'note';

/** 模拟考试抽题来源池 */
export type ExamSourceScope = 'all' | 'unanswered' | 'wrong' | 'filtered';

/** 模拟考试题型配额模式：按各题型具体题数 / 按总题数与各题型比例 */
export type ExamAllocMode = 'count' | 'ratio';

/**
 * 原始平台导出 JSON 中的选项结构（兼容 answerList 数组项）
 */
export interface RawAnswerListItem {
  cred?: string;
  content?: string;
  content_img?: string;
  content_video?: string;
}

/**
 * 原始外部 JSON 题库条目（兼容单选、判断、多选及已标准化二次导入结构）
 */
export interface RawQuestionItem {
  id?: string | number;
  gz?: string;
  subjectid?: string | number;
  qtype?: string;
  stem?: string;
  stem_img?: string;
  a?: string;
  a_img?: string;
  b?: string;
  b_img?: string;
  c?: string;
  c_img?: string;
  d?: string;
  d_img?: string;
  e?: string;
  e_img?: string;
  f?: string;
  f_img?: string;
  answer?: string;
  analysis?: string;
  analysis_ai?: string;
  answerList?: RawAnswerListItem[];
  // 以下为本系统已标准化后可能存在的字段
  _normalized?: boolean;
  isJudge?: boolean;
  isMulti?: boolean;
  stemImg?: string;
  options?: NormalizedOption[];
  analysisAi?: string;
}

/**
 * 标准化后的题目选项实体
 */
export interface NormalizedOption {
  /** 逻辑键值：单选/多选为 'A'~'F'，判断题统一为 '正确' | '错误' */
  key: string;
  /** 视觉角标：单选/多选为 'A'~'F'，判断题为 '✓' | '✗' */
  badge: string;
  /** 选项正文 */
  text: string;
  /** 选项配图 URL（无图为空字符串） */
  img: string;
}

/**
 * 运行时带有视觉乱序映射的选项视图对象
 */
export interface OptionViewItem extends NormalizedOption {
  /** 实际展示在页面上的角标（未开启乱序时等于 badge，开启乱序时为重排后的 A/B/C...） */
  displayBadge: string;
}

/**
 * 标准化后的核心题目实体
 */
export interface NormalizedQuestion {
  /** 内部标准化标记，防止多文件合并时重复清洗 */
  _normalized: true;
  /** 全局唯一题目 ID（统一规范为字符串） */
  id: string;
  /** 工种或专业分类 */
  gz: string;
  /** 标准化题型名称（如 '单选' | '判断' | '多选'） */
  qtype: string;
  /** 是否为判断题 */
  isJudge: boolean;
  /** 是否为多选题 */
  isMulti: boolean;
  /** 题干纯文本 */
  stem: string;
  /** 题干配图完整 URL */
  stemImg: string;
  /** 标准化选项列表 */
  options: NormalizedOption[];
  /** 标准正确答案（单选如 'A'，多选按字母排序如 'ABC'，判断为 '正确' 或 '错误'） */
  answer: string;
  /** 官方解析文本 */
  analysis: string;
  /** AI 智能解析文本 */
  analysisAi: string;
  /** 运行时预计算的小写检索索引（按字段拆离，供多选范围检索极速匹配） */
  searchIndex?: {
    stem: string;
    options: string;
    analysis: string;
    analysisAi: string;
  };
}

/**
 * 单道题目的用户作答记录
 */
export interface AnswerRecord {
  /** 用户所选答案 */
  userAns: string;
  /** 是否回答正确 */
  isCorrect: boolean;
  /** 最后作答时间戳（毫秒） */
  updatedAt: number;
}

/**
 * 持久化的用户学习进度模型（自动保存）
 */
export interface UserProgressState {
  /** 作答记录映射表：{ [questionId]: AnswerRecord } */
  records: Record<string, AnswerRecord>;
  /** 错题本题目 ID 列表 */
  wrongIds: string[];
  /** 收藏夹题目 ID 列表 */
  favIds: string[];
  /** 个人笔记映射表：{ [questionId]: string } */
  notes: Record<string, string>;
  /** 顺序刷题断点题目 ID */
  lastSeqId: string | null;
  /** 当前连续答对计数 */
  currentStreak: number;
  /** 历史最高连对记录 */
  bestStreak: number;
  /** 最后修改时间戳 */
  lastModifiedAt: number;
}

/**
 * 持久化的用户系统偏好设置
 */
export interface UserSettings {
  /** 答对后是否自动跳转下一题 */
  autoNextOnCorrect: boolean;
  /** 自动跳转延迟毫秒数 */
  autoNextDelay: number;
  /** 答对历史错题后是否自动移出错题本 */
  autoRemoveWrong: boolean;
  /** 是否随机打乱单选/多选选项顺序 */
  shuffleOptions: boolean;
  /** 界面配色主题 */
  theme: ThemeMode;
  /** 阅读字号档位 */
  fontSize: FontSizeLevel;
  /** 用户自定义的搜索字段集合 */
  searchScopes: SearchScopeKey[];
}

/**
 * 左侧多维组合筛选条件
 */
export interface FilterCriteria {
  qtype: string;
  gz: string;
  status: StatusFilter;
  keyword: string;
  searchScopes: SearchScopeKey[];
}

/**
 * 模拟考试单个题型的配额配置行
 */
export interface ExamTypeRule {
  /** 题型名称（如 '单选' | '判断' | '多选'） */
  qtype: string;
  /** 是否勾选参与本次模拟组卷 */
  enabled: boolean;
  /** 按数量模式时的抽取题数 */
  count: number;
  /** 按比例模式时的百分比权重 */
  ratio: number;
}

/**
 * 模拟考试会话状态
 */
export interface ExamSessionState {
  active: boolean;
  submitted: boolean;
  questions: NormalizedQuestion[];
  answers: Record<string, string>;
  durationSec: number;
  remainingSec: number;
  startedAt: number;
  passScore: number;
  timerHandle: number | null;
}

/**
 * 进度备份文件标准格式
 */
export interface ProgressBackupPayload {
  version: number;
  exportedAt: string;
  userState: UserProgressState;
  settings: UserSettings;
}

/**
 * 扩展全局 Window 对象与 Vite 编译期注入常量声明
 */
declare global {
  interface Window {
    __EMBEDDED_QUESTIONS__?: RawQuestionItem[] | null;
    __EMBEDDED_LOCKED__?: boolean;
  }
  const __APP_VERSION__: string;
  const __BUILD_TARGET__: string;
  const __BUILD_TIME__: string;
}

