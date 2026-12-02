/**
 * ============================================================================
 * 文件路径：src/services/storage.ts
 * 模块职责：企业级双层高容错持久化存储引擎
 * ----------------------------------------------------------------------------
 * 核心架构设计：
 * 1. 大容量题库存储：优先持久化至浏览器 IndexedDB（突破 localStorage 5MB 配额限制，
 *    可稳定承载上万道附带长篇 AI 解析的题目）；在无痕模式或受限容器下自动无感降级至
 *    localStorage 或内存运行，确保永不崩溃。
 * 2. 自动保存做题记录：采用「localStorage 实时同步写入 + IndexedDB 异步双写镜像」架构，
 *    每次答题、收藏、记笔记或关页瞬间均实时落盘；应用重启时自动比对双端 lastModifiedAt
 *    时间戳，始终恢复最新完整记录。
 * 3. 强容错数据清洗：提供 sanitizeUserState 与 sanitizeSettings 严格校验函数，
 *    抵御跨版本升级字段差异或外部损坏备份文件带来的空指针风险。
 * ============================================================================
 */

import type {
  AnswerRecord,
  FontSizeLevel,
  NormalizedQuestion,
  RawQuestionItem,
  SearchScopeKey,
  ThemeMode,
  UserProgressState,
  UserSettings
} from '../types/quiz';

const STORAGE_CONST = {
  DB_NAME: 'EnterpriseOfflineQuizDB_v3',
  DB_VERSION: 1,
  STORE_BANK: 'questionBanks',
  STORE_META: 'userSnapshots',
  BANK_KEY: 'primary_bank',
  STATE_MIRROR_KEY: 'progress_mirror',
  LS_BANK_FALLBACK: 'eoq_bank_fallback_v3',
  LS_STATE_KEY: 'eoq_user_state_v3',
  LS_SETTINGS_KEY: 'eoq_user_settings_v3'
} as const;

const VALID_THEMES: readonly ThemeMode[] = ['light', 'sepia', 'dark'];
const VALID_FONTS: readonly FontSizeLevel[] = ['sm', 'md', 'lg', 'xl'];
const VALID_SCOPES: readonly SearchScopeKey[] = ['stem', 'options', 'analysis', 'analysisAi', 'note'];

/**
 * 系统默认偏好设置（显式指定 Object.freeze<UserSettings> 泛型，确保联合字面量数组精确推导）
 */
export const DEFAULT_SETTINGS: Readonly<UserSettings> = Object.freeze<UserSettings>({
  autoNextOnCorrect: true,
  autoNextDelay: 800,
  autoRemoveWrong: true,
  shuffleOptions: false,
  theme: 'light',
  fontSize: 'md',
  searchScopes: ['stem', 'options']
});

/**
 * 创建全新的空白用户学习进度对象
 */
export function createEmptyUserState(): UserProgressState {
  return {
    records: {},
    wrongIds: [],
    favIds: [],
    notes: {},
    lastSeqId: null,
    currentStreak: 0,
    bestStreak: 0,
    lastModifiedAt: 0
  };
}

/**
 * 强容错清洗外部或本地读取的用户进度对象，确保所有字段与类型完全合法
 * @param raw 未校验的原始反序列化对象
 */
export function sanitizeUserState(raw: unknown): UserProgressState {
  const base = createEmptyUserState();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;

  // 1. 清洗历史作答记录字典
  if (obj.records && typeof obj.records === 'object' && !Array.isArray(obj.records)) {
    const rawRecs = obj.records as Record<string, unknown>;
    const cleanRecs: Record<string, AnswerRecord> = {};
    for (const [qid, rec] of Object.entries(rawRecs)) {
      if (!rec || typeof rec !== 'object') continue;
      const r = rec as Record<string, unknown>;
      cleanRecs[String(qid)] = {
        userAns: String(r.userAns ?? ''),
        isCorrect: Boolean(r.isCorrect),
        updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now()
      };
    }
    base.records = cleanRecs;
  }

  // 2. 清洗错题本与收藏夹 ID 列表（统一转为字符串并去重）
  if (Array.isArray(obj.wrongIds)) {
    base.wrongIds = Array.from(
      new Set(obj.wrongIds.filter((v: unknown): boolean => v !== null && v !== undefined).map(String))
    );
  }
  if (Array.isArray(obj.favIds)) {
    base.favIds = Array.from(
      new Set(obj.favIds.filter((v: unknown): boolean => v !== null && v !== undefined).map(String))
    );
  }

  // 3. 清洗个人学习笔记字典
  if (obj.notes && typeof obj.notes === 'object' && !Array.isArray(obj.notes)) {
    const rawNotes = obj.notes as Record<string, unknown>;
    const cleanNotes: Record<string, string> = {};
    for (const [qid, note] of Object.entries(rawNotes)) {
      const text = String(note ?? '').trim();
      if (text) cleanNotes[String(qid)] = text;
    }
    base.notes = cleanNotes;
  }

  // 4. 清洗断点、连对统计与时间戳
  base.lastSeqId = obj.lastSeqId !== undefined && obj.lastSeqId !== null ? String(obj.lastSeqId) : null;
  base.currentStreak =
    typeof obj.currentStreak === 'number' && Number.isFinite(obj.currentStreak) && obj.currentStreak >= 0
      ? Math.floor(obj.currentStreak)
      : 0;
  base.bestStreak =
    typeof obj.bestStreak === 'number' && Number.isFinite(obj.bestStreak) && obj.bestStreak >= 0
      ? Math.floor(obj.bestStreak)
      : 0;
  base.lastModifiedAt =
    typeof obj.lastModifiedAt === 'number' && Number.isFinite(obj.lastModifiedAt) && obj.lastModifiedAt >= 0
      ? obj.lastModifiedAt
      : 0;

  return base;
}

/**
 * 强容错清洗系统偏好设置对象，对越界或非法值自动回退至安全默认值
 * @param raw 未校验的原始设置对象
 */
export function sanitizeSettings(raw: unknown): UserSettings {
  const merged: UserSettings = {
    ...DEFAULT_SETTINGS,
    searchScopes: [...DEFAULT_SETTINGS.searchScopes]
  };
  if (!raw || typeof raw !== 'object') return merged;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.autoNextOnCorrect === 'boolean') merged.autoNextOnCorrect = obj.autoNextOnCorrect;
  if (
    typeof obj.autoNextDelay === 'number' &&
    Number.isFinite(obj.autoNextDelay) &&
    obj.autoNextDelay >= 150 &&
    obj.autoNextDelay <= 5000
  ) {
    merged.autoNextDelay = Math.floor(obj.autoNextDelay);
  }
  if (typeof obj.autoRemoveWrong === 'boolean') merged.autoRemoveWrong = obj.autoRemoveWrong;
  if (typeof obj.shuffleOptions === 'boolean') merged.shuffleOptions = obj.shuffleOptions;

  if (typeof obj.theme === 'string' && VALID_THEMES.includes(obj.theme as ThemeMode)) {
    merged.theme = obj.theme as ThemeMode;
  }
  if (typeof obj.fontSize === 'string' && VALID_FONTS.includes(obj.fontSize as FontSizeLevel)) {
    merged.fontSize = obj.fontSize as FontSizeLevel;
  }

  if (Array.isArray(obj.searchScopes)) {
    const filtered = obj.searchScopes.filter(
      (s: unknown): s is SearchScopeKey =>
        typeof s === 'string' && VALID_SCOPES.includes(s as SearchScopeKey)
    );
    // 至少保留一个搜索范围，防止外部配置损坏导致所有检索恒为空
    if (filtered.length > 0) {
      merged.searchScopes = Array.from(new Set(filtered));
    }
  }

  return merged;
}

class DualStorageService {
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  /**
   * 懒加载并复用全局唯一的 IndexedDB 数据库连接
   */
  private openDB(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      if (typeof window === 'undefined' || !window.indexedDB) {
        resolve(null);
        return;
      }
      try {
        const request = window.indexedDB.open(STORAGE_CONST.DB_NAME, STORAGE_CONST.DB_VERSION);
        request.onupgradeneeded = (event: IDBVersionChangeEvent): void => {
          const db = (event.target as IDBOpenDBRequest).result;
          if (!db.objectStoreNames.contains(STORAGE_CONST.STORE_BANK)) {
            db.createObjectStore(STORAGE_CONST.STORE_BANK);
          }
          if (!db.objectStoreNames.contains(STORAGE_CONST.STORE_META)) {
            db.createObjectStore(STORAGE_CONST.STORE_META);
          }
        };
        request.onsuccess = (event: Event): void => {
          resolve((event.target as IDBOpenDBRequest).result);
        };
        request.onerror = (): void => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  /**
   * 持久化完整标准化题库（写入前剥离运行时检索索引以降低磁盘占用）
   * @param questions 标准化题目数组
   * @returns 成功落盘返回 true，存储受限降级仅留内存时返回 false
   */
  public async saveBank(questions: readonly NormalizedQuestion[]): Promise<boolean> {
    const compactPayload = questions.map(({ searchIndex: _omit, ...rest }) => rest);
    const db = await this.openDB();

    if (db) {
      const savedToIdb = await new Promise<boolean>((resolve) => {
        try {
          const tx = db.transaction(STORAGE_CONST.STORE_BANK, 'readwrite');
          tx.objectStore(STORAGE_CONST.STORE_BANK).put(compactPayload, STORAGE_CONST.BANK_KEY);
          tx.oncomplete = (): void => resolve(true);
          tx.onerror = (): void => resolve(false);
        } catch {
          resolve(false);
        }
      });

      if (savedToIdb) {
        try {
          window.localStorage.removeItem(STORAGE_CONST.LS_BANK_FALLBACK);
        } catch {
          // 忽略降级键清理异常
        }
        return true;
      }
    }

    // IndexedDB 不可用时降级写入 localStorage
    try {
      window.localStorage.setItem(STORAGE_CONST.LS_BANK_FALLBACK, JSON.stringify(compactPayload));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 读取本地缓存的题库原始数组
   */
  public async loadBank(): Promise<RawQuestionItem[] | null> {
    const db = await this.openDB();
    if (db) {
      const idbData = await new Promise<RawQuestionItem[] | null>((resolve) => {
        try {
          const tx = db.transaction(STORAGE_CONST.STORE_BANK, 'readonly');
          const req = tx.objectStore(STORAGE_CONST.STORE_BANK).get(STORAGE_CONST.BANK_KEY);
          req.onsuccess = (): void => {
            const res: unknown = req.result;
            resolve(Array.isArray(res) && res.length > 0 ? (res as RawQuestionItem[]) : null);
          };
          req.onerror = (): void => resolve(null);
        } catch {
          resolve(null);
        }
      });
      if (idbData) return idbData;
    }

    try {
      const raw = window.localStorage.getItem(STORAGE_CONST.LS_BANK_FALLBACK);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed as RawQuestionItem[];
        }
      }
    } catch {
      // 忽略损坏的降级缓存
    }
    return null;
  }

  /**
   * 彻底清空本地存储的题库数据
   */
  public async clearBank(): Promise<void> {
    const db = await this.openDB();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORAGE_CONST.STORE_BANK, 'readwrite');
          tx.objectStore(STORAGE_CONST.STORE_BANK).delete(STORAGE_CONST.BANK_KEY);
          tx.oncomplete = (): void => resolve();
          tx.onerror = (): void => resolve();
        } catch {
          resolve();
        }
      });
    }
    try {
      window.localStorage.removeItem(STORAGE_CONST.LS_BANK_FALLBACK);
    } catch {
      // 忽略异常
    }
  }

  /**
   * 同步读取用户学习进度（用于页面首屏零延迟初始化）
   */
  public loadUserStateSync(): UserProgressState {
    try {
      const raw = window.localStorage.getItem(STORAGE_CONST.LS_STATE_KEY);
      if (!raw) return createEmptyUserState();
      return sanitizeUserState(JSON.parse(raw));
    } catch {
      return createEmptyUserState();
    }
  }

  /**
   * 异步双端核对 localStorage 与 IndexedDB 镜像时间戳，始终恢复最新一份做题进度
   */
  public async loadLatestUserState(): Promise<UserProgressState> {
    const lsState = this.loadUserStateSync();
    const db = await this.openDB();
    if (!db) return lsState;

    const idbState = await new Promise<UserProgressState | null>((resolve) => {
      try {
        const tx = db.transaction(STORAGE_CONST.STORE_META, 'readonly');
        const req = tx.objectStore(STORAGE_CONST.STORE_META).get(STORAGE_CONST.STATE_MIRROR_KEY);
        req.onsuccess = (): void => {
          resolve(req.result ? sanitizeUserState(req.result) : null);
        };
        req.onerror = (): void => resolve(null);
      } catch {
        resolve(null);
      }
    });

    if (idbState && idbState.lastModifiedAt > lsState.lastModifiedAt) {
      try {
        window.localStorage.setItem(STORAGE_CONST.LS_STATE_KEY, JSON.stringify(idbState));
      } catch {
        // 忽略 localStorage 回写配额异常
      }
      return idbState;
    }
    return lsState;
  }

  /**
   * 自动保存用户学习进度（同步写入 localStorage + 异步双写镜像至 IndexedDB）
   */
  public saveUserState(state: UserProgressState): boolean {
    let lsOk = false;
    try {
      window.localStorage.setItem(STORAGE_CONST.LS_STATE_KEY, JSON.stringify(state));
      lsOk = true;
    } catch {
      lsOk = false;
    }

    // 异步将快照镜像写入 IndexedDB，防止大体积笔记触发 localStorage 配额上限
    void this.openDB().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction(STORAGE_CONST.STORE_META, 'readwrite');
        tx.objectStore(STORAGE_CONST.STORE_META).put(state, STORAGE_CONST.STATE_MIRROR_KEY);
      } catch {
        // 静默容错，不影响主流程交互
      }
    });

    return lsOk;
  }

  /**
   * 读取系统偏好设置
   */
  public loadSettings(): UserSettings {
    try {
      const raw = window.localStorage.getItem(STORAGE_CONST.LS_SETTINGS_KEY);
      if (!raw) return sanitizeSettings(null);
      return sanitizeSettings(JSON.parse(raw));
    } catch {
      return sanitizeSettings(null);
    }
  }

  /**
   * 持久化系统偏好设置
   */
  public saveSettings(settings: UserSettings): boolean {
    try {
      window.localStorage.setItem(STORAGE_CONST.LS_SETTINGS_KEY, JSON.stringify(settings));
      return true;
    } catch {
      return false;
    }
  }
}

/** 导出全局双层持久化服务单例 */
export const StorageService = new DualStorageService();

