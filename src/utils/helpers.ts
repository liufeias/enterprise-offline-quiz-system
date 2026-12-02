/**
 * ============================================================================
 * 文件路径：src/utils/helpers.ts
 * 模块职责：零外部依赖的企业级通用基础工具库
 * ----------------------------------------------------------------------------
 * 包含：
 * 1. XSS 防护 HTML 转义与多词精准高亮渲染；
 * 2. 可取消式高频防抖器（用于实时搜索与自动保存）；
 * 3. 无偏 Fisher-Yates 随机洗牌算法；
 * 4. 模拟考试「按比例组卷」最大余额法 + 题池上限容量重分配算法；
 * 5. 本地文件安全下载、时间格式化与图片地址补全。
 * ============================================================================
 */

/** 默认相对路径图片补全域名（兼容原平台相对地址资源） */
const DEFAULT_IMG_ORIGIN = 'https://liming.taijieyun.com';

/**
 * HTML 特殊字符安全转义，彻底杜绝题干、解析或个人笔记中的 XSS 脚本注入风险
 * @param input 任意类型原始输入
 * @returns 安全转义后的 HTML 字符串
 */
export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 将用户输入的搜索关键词按空白字符切分为去重后的有效词条列表
 * @param rawKeyword 原始输入字符串（如 "安全生产  隐患"）
 * @returns 小写去重后的词条数组（如 ["安全生产", "隐患"]）
 */
export function tokenizeKeyword(rawKeyword: string): string[] {
  const trimmed = rawKeyword.trim().toLowerCase();
  if (!trimmed) return [];
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return Array.from(new Set(parts));
}

/**
 * 正则表达式元字符转义
 */
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在安全转义后的文本中对多个关键词执行无冲突高亮标注
 * 设计说明：
 * 1. 先对原文本做 HTML 转义，确保不会破坏 HTML 标签结构；
 * 2. 将所有关键词按长度降序拼接为一个联合正则，单次扫描完成替换，
 *    避免多次 replace 误把前一次插入的 <mark class="hl"> 标签本身再次替换。
 * @param rawText 原始纯文本
 * @param keyword 用户输入的搜索关键词（支持空格分隔多词）
 * @returns 带有 <mark class="hl"> 高亮标签的安全 HTML 字符串
 */
export function highlightText(rawText: string, keyword: string): string {
  const safeText = escapeHtml(rawText);
  const tokens = tokenizeKeyword(keyword);
  if (tokens.length === 0) return safeText;

  // 按词条长度降序排列，保证长词优先匹配
  const escapedTokens = tokens
    .sort((a, b) => b.length - a.length)
    .map((t) => escapeRegExp(escapeHtml(t)));

  try {
    const pattern = new RegExp(`(${escapedTokens.join('|')})`, 'gi');
    return safeText.replace(pattern, '<mark class="hl">$1</mark>');
  } catch {
    return safeText;
  }
}

/**
 * 带手动取消能力的强类型防抖包装函数
 * @param fn 待执行的业务回调函数
 * @param delayMs 防抖等待时长（毫秒）
 */
export function debounce<TArgs extends unknown[]>(
  fn: (...args: TArgs) => void,
  delayMs = 220
): ((...args: TArgs) => void) & { cancel: () => void } {
  let timerId: number | null = null;

  const wrapped = (...args: TArgs): void => {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
    timerId = window.setTimeout(() => {
      timerId = null;
      fn(...args);
    }, delayMs);
  };

  wrapped.cancel = (): void => {
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
  };

  return wrapped;
}

/**
 * 标准 Fisher-Yates 无偏随机洗牌算法（不修改原数组，返回全新打乱数组）
 * @param items 原始只读数组
 * @returns 随机排列的新数组
 */
export function shuffle<T>(items: readonly T[]): T[] {
  const result = items.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

/**
 * 将秒数格式化为两位对齐的 MM:SS（超出 1 小时时平滑展示总分钟数或 HH:MM:SS）
 * @param totalSeconds 非负秒数
 */
export function formatDuration(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safeSec / 3600);
  const mins = Math.floor((safeSec % 3600) / 60);
  const secs = safeSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * 生成 YYYY-MM-DD 格式的本地日期标签（用于规范导出文件名）
 */
export function formatDateTag(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 触发浏览器下载本地文本文件，并延迟安全回收 ObjectURL 防止内存泄漏
 * @param content 文件完整文本内容
 * @param filename 下载默认文件名
 * @param mimeType 文件 MIME 类型
 */
export function downloadFile(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  // 延迟释放 URL，兼容移动端浏览器异步接管下载流的场景
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 2000);
}

/**
 * 补全可能为相对路径的题目或选项图片地址
 */
export function resolveImageUrl(rawUrl: unknown, baseOrigin: string = DEFAULT_IMG_ORIGIN): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^(https?:|data:|blob:)/i.test(trimmed)) return trimmed;
  return `${baseOrigin}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
}

/** 按比例分配时的单个题型输入项 */
export interface RatioAllocationInput {
  key: string;
  /** 用户设定的比例权重（任意正数，系统会自动归一化，无需强制相加等于 100） */
  weight: number;
  /** 该题型在当前抽题池中的实际可用库存上限 */
  maxAvailable: number;
}

/**
 * 基于「迭代容量封顶 + 最大余额法（Hamilton Method）」的精确题数分配算法
 * ----------------------------------------------------------------------------
 * 业务价值：
 * 1. 当用户选择「按比例组卷」并填写如 单选 60% / 判断 40%（甚至 3:2 任意比例）时，
 *    精准把目标总题数拆分为整数，确保各题型之和严格等于目标总数（不超过总库存）。
 * 2. 若某题型按比例分得的题数超过其实际库存上限，自动将该题型封顶为库存最大值，
 *    并将多余配额按权重重新公平分配给其他仍有余量的题型，杜绝出现抽题不足的异常。
 *
 * @param totalTarget 用户期望的试卷总题数
 * @param items 参与抽题的各题型权重与库存信息
 * @returns 每个题型最终分配到的精确整数题数映射表
 */
export function allocateByRatio(
  totalTarget: number,
  items: readonly RatioAllocationInput[]
): Record<string, number> {
  const result: Record<string, number> = {};
  items.forEach((item) => {
    result[item.key] = 0;
  });

  const validItems = items.filter((item) => item.weight > 0 && item.maxAvailable > 0);
  if (validItems.length === 0 || totalTarget <= 0) {
    return result;
  }

  const totalCapacity = validItems.reduce((sum, item) => sum + item.maxAvailable, 0);
  let remaining = Math.min(Math.floor(totalTarget), totalCapacity);

  // 可继续接受配额的未封顶候选池
  let activePool = validItems.map((item) => ({ ...item }));

  // 迭代分配：每次处理触及库存上限的题型，直至没有溢出或剩余配额归零
  while (remaining > 0 && activePool.length > 0) {
    const totalWeight = activePool.reduce((sum, item) => sum + item.weight, 0);
    if (totalWeight <= 0) break;

    let overflowDetected = false;
    const provisional = activePool.map((item) => {
      const exact = (remaining * item.weight) / totalWeight;
      const floored = Math.floor(exact);
      return {
        item,
        exact,
        floored,
        remainder: exact - floored
      };
    });

    // 检查是否存在单类超过库存上限的情况
    const nextPool: RatioAllocationInput[] = [];
    for (const entry of provisional) {
      if (entry.exact >= entry.item.maxAvailable) {
        result[entry.item.key] = entry.item.maxAvailable;
        remaining -= entry.item.maxAvailable;
        overflowDetected = true;
      } else {
        nextPool.push(entry.item);
      }
    }

    if (overflowDetected) {
      activePool = nextPool;
      continue;
    }

    // 均未超出库存：应用最大余额法补足因向下取整产生的零头
    let allocatedThisRound = 0;
    for (const entry of provisional) {
      result[entry.item.key] = entry.floored;
      allocatedThisRound += entry.floored;
    }

    let leftover = remaining - allocatedThisRound;
    provisional.sort((a, b) => b.remainder - a.remainder);

    for (const entry of provisional) {
      if (leftover <= 0) break;
      if (result[entry.item.key] < entry.item.maxAvailable) {
        result[entry.item.key] += 1;
        leftover -= 1;
      }
    }
    remaining = 0;
  }

  return result;
}

