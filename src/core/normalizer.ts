/**
 * ============================================================================
 * 文件路径：src/core/normalizer.ts
 * 模块职责：多源题库数据清洗、题型精准识别、ID 去重与字段级检索引擎预处理
 * ----------------------------------------------------------------------------
 * 核心生产级特性：
 * 1. 多源格式高容错兼容：
 *    - 完整兼容单选题（含 answerList 数组或 a~f 扁平字段）；
 *    - 完整兼容判断题（answerList 为空、选项位于 a/b、answer 为「正确/错误/对/错/A/B」等）；
 *    - 完整兼容多选题（自动清洗逗号/空格等分隔符并将答案按字母升序去重规范化）；
 *    - 完整兼容已标准化数据的二次合并导入（防止重复清洗损坏字段）。
 * 2. 全量显式强类型标注：严格通过 TypeScript strict / noImplicitAny 零警告检查。
 * 3. 高性能分字段检索索引：在清洗阶段预构建各字段小写字符串（searchIndex），
 *    确保上万道题下执行「自由勾选搜索范围 + 多词联合过滤」依然在数毫秒内完成。
 * ============================================================================
 */

import type {
  NormalizedOption,
  NormalizedQuestion,
  RawAnswerListItem,
  RawQuestionItem
} from '../types/quiz';
import { resolveImageUrl } from '../utils/helpers';

/** 扁平选项字段键名常量（严格字面量联合类型，保障属性访问类型安全） */
const OPTION_KEYS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;

/**
 * 为单道标准化题目构建按字段隔离的小写检索索引
 * @param q 不含 searchIndex 的标准化题目主体
 * @returns 分字段小写检索索引对象
 */
function buildSearchIndex(
  q: Omit<NormalizedQuestion, 'searchIndex'>
): NonNullable<NormalizedQuestion['searchIndex']> {
  return {
    stem: q.stem.toLowerCase(),
    options: q.options
      .map((opt: NormalizedOption): string => opt.text)
      .join('\n')
      .toLowerCase(),
    analysis: q.analysis.toLowerCase(),
    analysisAi: q.analysisAi.toLowerCase()
  };
}

/**
 * 将原始或混合来源的题目列表清洗标准化，并按题目 ID 自动去重
 * @param rawList 原始题目数组（允许包含部分脏数据或已标准化数据）
 * @returns 严格符合企业领域契约的标准化题目数组
 */
export function normalizeQuestions(rawList: readonly RawQuestionItem[]): NormalizedQuestion[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];

  const dedupMap = new Map<string, NormalizedQuestion>();

  rawList.forEach((item: RawQuestionItem, index: number): void => {
    if (!item || typeof item !== 'object') return;
    const stem = String(item.stem ?? '').trim();
    if (!stem) return;

    // 统一将题目主键 ID 规范为非空字符串；若源数据缺失 ID 则基于顺序与题干前缀生成稳定兜底键
    const id =
      item.id !== undefined && item.id !== null && String(item.id).trim() !== ''
        ? String(item.id).trim()
        : `auto_${index}_${stem.slice(0, 16)}`;

    // 快速通道：若条目已由本系统标准化（例如二次合并导入或从独立打包版加载），直接校验并重建运行时索引
    if (
      item._normalized === true &&
      Array.isArray(item.options) &&
      item.options.length > 0 &&
      typeof item.isJudge === 'boolean' &&
      typeof item.isMulti === 'boolean'
    ) {
      const existingOptions: readonly NormalizedOption[] = item.options;
      const normalizedItem: NormalizedQuestion = {
        _normalized: true,
        id,
        gz: String(item.gz ?? '默认分类').trim() || '默认分类',
        qtype: String(
          item.qtype ?? (item.isJudge ? '判断' : item.isMulti ? '多选' : '单选')
        ).trim(),
        isJudge: item.isJudge,
        isMulti: item.isMulti,
        stem,
        stemImg: resolveImageUrl(item.stemImg ?? item.stem_img),
        options: existingOptions.map(
          (o: NormalizedOption): NormalizedOption => ({
            key: String(o.key ?? '').trim(),
            badge: String(o.badge ?? o.key ?? '').trim(),
            text: String(o.text ?? '').trim(),
            img: resolveImageUrl(o.img)
          })
        ),
        answer: String(item.answer ?? '').trim(),
        analysis: String(item.analysis ?? '').trim(),
        analysisAi: String(item.analysisAi ?? item.analysis_ai ?? '').trim()
      };
      normalizedItem.searchIndex = buildSearchIndex(normalizedItem);
      dedupMap.set(id, normalizedItem);
      return;
    }

    // 1. 解析题目选项列表（优先使用非空的 answerList 数组，为空时自动回退解析 a~f 扁平字段）
    let opts: NormalizedOption[] = [];
    if (Array.isArray(item.answerList) && item.answerList.length > 0) {
      const rawAnswerList: readonly RawAnswerListItem[] = item.answerList;
      opts = rawAnswerList
        .filter(
          (entry: RawAnswerListItem): boolean =>
            Boolean(entry) &&
            (String(entry.content ?? '').trim() !== '' ||
              String(entry.content_img ?? '').trim() !== '')
        )
        .map((entry: RawAnswerListItem): NormalizedOption => {
          const upperKey = String(entry.cred ?? '').trim().toUpperCase();
          return {
            key: upperKey,
            badge: upperKey,
            text: String(entry.content ?? '').trim(),
            img: resolveImageUrl(entry.content_img)
          };
        });
    } else {
      OPTION_KEYS.forEach((letter): void => {
        const textVal = String(item[letter] ?? '').trim();
        const imgKey = `${letter}_img` as keyof RawQuestionItem;
        const imgVal = resolveImageUrl(item[imgKey]);
        if (textVal !== '' || imgVal !== '') {
          const upper = letter.toUpperCase();
          opts.push({
            key: upper,
            badge: upper,
            text: textVal,
            img: imgVal
          });
        }
      });
    }

    // 2. 精准识别题型：判断 / 多选 / 单选
    const rawQtype = String(item.qtype ?? '').trim();
    let answer = String(item.answer ?? '').trim();
    const isJudge =
      rawQtype.includes('判断') ||
      answer === '正确' ||
      answer === '错误' ||
      answer === '对' ||
      answer === '错';

    if (isJudge) {
      // 判断题专项规范：选项键名统一为「正确」「错误」，角标统一使用 ✓ / ✗
      if (opts.length === 0) {
        opts = [
          { key: '正确', badge: '✓', text: '正确', img: '' },
          { key: '错误', badge: '✗', text: '错误', img: '' }
        ];
      } else {
        opts = opts.map((opt: NormalizedOption, idx: number): NormalizedOption => {
          const label = opt.text || (idx === 0 ? '正确' : '错误');
          const badge = label === '正确' ? '✓' : label === '错误' ? '✗' : opt.badge;
          return { key: label, badge, text: label, img: opt.img };
        });
      }

      // 容错映射各类常见判断题答案编码（A/B、对/错、T/F、1/0、√/×）
      const upperAns = answer.toUpperCase();
      if (['A', '对', 'T', 'TRUE', '1', '√', '正确'].includes(upperAns)) {
        answer = '正确';
      } else if (['B', '错', 'F', 'FALSE', '0', '×', '错误'].includes(upperAns)) {
        answer = '错误';
      }
    } else {
      // 单选与多选题：剥离标点空格、去重并按字母升序排列（如 "C, A" -> "AC"）
      answer = answer
        .toUpperCase()
        .replace(/[^A-Z]/g, '')
        .split('')
        .filter((ch: string, pos: number, arr: string[]): boolean => arr.indexOf(ch) === pos)
        .sort()
        .join('');
    }

    const isMulti = !isJudge && (rawQtype.includes('多选') || answer.length > 1);
    const finalQtype = rawQtype || (isJudge ? '判断' : isMulti ? '多选' : '单选');

    const normalized: NormalizedQuestion = {
      _normalized: true,
      id,
      gz: String(item.gz ?? '默认分类').trim() || '默认分类',
      qtype: finalQtype,
      isJudge,
      isMulti,
      stem,
      stemImg: resolveImageUrl(item.stem_img ?? item.stemImg),
      options: opts,
      answer,
      analysis: String(item.analysis ?? '').trim(),
      analysisAi: String(item.analysis_ai ?? item.analysisAi ?? '').trim()
    };

    normalized.searchIndex = buildSearchIndex(normalized);
    dedupMap.set(id, normalized);
  });

  return Array.from(dedupMap.values());
}

