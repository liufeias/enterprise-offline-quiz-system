/**
 * ============================================================================
 * 文件路径：src/services/io.ts
 * 模块职责：题库 JSON 导入合并、纯净独立离线 HTML 打包与进度/错题导出服务
 * ----------------------------------------------------------------------------
 * 核心生产级保证：
 * 1. 多文件批量 JSON 导入解析，对单文件异常做隔离上报，不因某个坏文件中断整批导入。
 * 2. 「打包带题库独立 HTML」严格剥离所有标记 data-hide-when-embedded="true" 的节点
 *    （导入/合并 JSON、打包独立 HTML、清空本地题库与引导页），同时向内嵌脚本注入
 *    window.__EMBEDDED_LOCKED__ = true，实现界面与逻辑双重锁定，生成极简纯净分发版。
 * 3. 智能识别当前运行形态：
 *    - 若运行于单文件离线构建版（__BUILD_TARGET__ === 'offline-singlefile'），
 *      直接基于当前已全内联的文档构建 100% 断网可运行的单文件 HTML。
 *    - 若运行于服务器多文件部署版（__BUILD_TARGET__ === 'server-multifile'），
 *      自动探测同目录是否部署了 ./offline-template.html 作为离线打包母版；
 *      若未部署母版，则友好提示用户使用 GitHub Actions 构建的单文件离线版执行打包，
 *      从根本上避免生成无法脱离服务器运行的失效 HTML。
 * ============================================================================
 */

import type {
  NormalizedQuestion,
  ProgressBackupPayload,
  RawQuestionItem,
  UserProgressState,
  UserSettings
} from '../types/quiz';
import { downloadFile, formatDateTag } from '../utils/helpers';
import { sanitizeSettings, sanitizeUserState } from './storage';

export interface JsonImportResult {
  questions: RawQuestionItem[];
  okFiles: number;
  failedFiles: string[];
}

export interface StandalonePackResult {
  ok: boolean;
  message: string;
  level: 'success' | 'warning' | 'error';
}

export const IOService = {
  /**
   * 批量读取并解析多个外部 JSON 题库文件
   */
  async parseQuestionFiles(fileList: FileList | readonly File[]): Promise<JsonImportResult> {
    const questions: RawQuestionItem[] = [];
    const failedFiles: string[] = [];
    let okFiles = 0;

    const files = Array.from(fileList);
    for (const file of files) {
      try {
        const text = await file.text();
        const parsed: unknown = JSON.parse(text);
        let extracted: unknown = null;

        if (Array.isArray(parsed)) {
          extracted = parsed;
        } else if (parsed && typeof parsed === 'object') {
          const obj = parsed as Record<string, unknown>;
          extracted = obj.list ?? obj.data ?? obj.exam ?? obj.questions ?? null;
        }

        if (!Array.isArray(extracted) || extracted.length === 0) {
          failedFiles.push(`${file.name}（未找到有效题目数组）`);
          continue;
        }

        questions.push(...(extracted as RawQuestionItem[]));
        okFiles += 1;
      } catch {
        failedFiles.push(`${file.name}（JSON 语法解析失败）`);
      }
    }

    return { questions, okFiles, failedFiles };
  },

  /**
   * 打包生成「自带完整题库、无导入/合并/再打包功能」的纯净独立单文件离线 HTML
   */
  async exportStandaloneHtml(
    questions: readonly NormalizedQuestion[],
    settings: UserSettings,
    isAlreadyLocked: boolean
  ): Promise<StandalonePackResult> {
    if (isAlreadyLocked) {
      return {
        ok: false,
        level: 'warning',
        message: '当前已是内嵌题库的纯净独立版，不支持二次打包'
      };
    }

    if (questions.length === 0) {
      return {
        ok: false,
        level: 'warning',
        message: '请先导入至少一份题库 JSON 后再打包'
      };
    }

    // 确定用于注入题库的单文件母版 HTML 源码
    let templateHtml: string | null = null;
    const externalModuleScripts = document.querySelectorAll('script[src]');

    if (__BUILD_TARGET__ === 'offline-singlefile' || externalModuleScripts.length === 0) {
      // 单文件离线构建版：所有 CSS 与 JS 均已内联，直接取当前文档作为母版
      templateHtml = '<!DOCTYPE html>\n' + document.documentElement.outerHTML;
    } else {
      // 服务器多文件部署版：尝试加载同路径下预先放置的 offline-template.html 母版
      try {
        const resp = await fetch('./offline-template.html', { cache: 'no-store' });
        if (resp.ok) {
          const text = await resp.text();
          if (text.includes('embedded-data-script')) {
            templateHtml = text;
          }
        }
      } catch {
        // 忽略网络拉取失败，进入下方明确指引提示
      }
    }

    if (!templateHtml) {
      return {
        ok: false,
        level: 'warning',
        message:
          '当前为服务器多文件部署版，拆分后的 JS 模块无法直接脱离服务器运行。请打开 GitHub Actions 构建的「单文件离线版 HTML」导入 JSON 后再打包，或在服务器根目录放置 offline-template.html。'
      };
    }

    // 1. 剥离运行时内存索引 searchIndex 以显著压缩打包体积
    const compactQuestions = questions.map(({ searchIndex: _omit, ...rest }) => rest);

    // 2. 对内嵌 JSON 字符串执行严格防注入转义（阻断 </script>、HTML 注释及非法行分隔符）
    const safeJson = JSON.stringify(compactQuestions)
      .replace(/<\//g, '<\\/')
      .replace(/<!--/g, '<\\!--')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');

    // 3. 解析母版 DOM 并彻底清理运行时动态残留与受限功能入口
    const parser = new DOMParser();
    const doc = parser.parseFromString(templateHtml, 'text/html');

    // 保留打包者当前偏好的主题与字号作为独立版默认外观
    doc.documentElement.setAttribute('data-theme', settings.theme);
    doc.documentElement.setAttribute('data-font', settings.fontSize);

    // 核心要求：从 DOM 中物理移除所有导入/合并 JSON、打包独立 HTML、清空题库与引导页元素
    doc.querySelectorAll('[data-hide-when-embedded="true"]').forEach((node) => {
      node.remove();
    });

    // 复位主视图、抽屉、弹窗与动态挂载容器，防止打包进当前用户的临时会话画面
    doc.getElementById('mainView')?.classList.add('hidden');
    doc.getElementById('mobileDock')?.classList.add('hidden');
    doc.getElementById('sidebarDrawer')?.classList.remove('drawer-open');
    doc.getElementById('drawerBackdrop')?.classList.remove('open');
    doc.getElementById('examBanner')?.classList.add('hidden');
    doc.getElementById('autoJumpBar')?.classList.add('hidden');
    doc.getElementById('noteEditorWrap')?.classList.add('hidden');
    doc.querySelectorAll('.modal-overlay').forEach((m) => m.classList.add('hidden'));

    const containersToClear = [
      'cardGrid',
      'optionsList',
      'toastContainer',
      'examReportBody',
      'examTypeAllocList',
      'typeFilterGroup',
      'gzFilterSelect'
    ];
    containersToClear.forEach((id) => {
      const el = doc.getElementById(id);
      if (el) el.innerHTML = '';
    });

    // 更新打包版标题与徽章初始文案
    doc.title = `离线刷题独立版（共 ${questions.length} 题）`;
    const badge = doc.getElementById('bankCountBadge');
    if (badge) badge.textContent = `共 ${questions.length} 题`;

    // 4. 注入内嵌题库数据与锁定标志位
    const embeddedScript = doc.getElementById('embedded-data-script');
    if (!embeddedScript) {
      return {
        ok: false,
        level: 'error',
        message: '打包失败：母版中缺少 embedded-data-script 注入锚点'
      };
    }

    embeddedScript.textContent = `\n    window.__EMBEDDED_QUESTIONS__ = ${safeJson};\n    window.__EMBEDDED_LOCKED__ = true;\n  `;

    // 5. 序列化并触发浏览器下载
    const finalHtml = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
    const filename = `离线刷题纯净独立版_${questions.length}题_${formatDateTag()}.html`;
    downloadFile(finalHtml, filename, 'text/html;charset=utf-8');

    return {
      ok: true,
      level: 'success',
      message: `已打包纯净独立版（共 ${questions.length} 题，已移除导入与打包功能），发到手机可直接断网刷题！`
    };
  },

  /**
   * 导出用户做题记录、错题本、收藏、笔记与偏好设置备份 JSON
   */
  exportProgressBackup(userState: UserProgressState, settings: UserSettings): void {
    const payload: ProgressBackupPayload = {
      version: 3,
      exportedAt: new Date().toISOString(),
      userState,
      settings
    };
    const filename = `刷题进度与笔记备份_${formatDateTag()}.json`;
    downloadFile(JSON.stringify(payload, null, 2), filename, 'application/json;charset=utf-8');
  },

  /**
   * 解析并强校验用户上传的进度备份文件
   */
  async parseProgressBackupFile(file: File): Promise<{
    userState: UserProgressState;
    settings?: UserSettings;
  }> {
    const text = await file.text();
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('备份文件格式无效');
    }
    const obj = parsed as Record<string, unknown>;
    const rawState = obj.userState ?? obj;
    const userState = sanitizeUserState(rawState);
    const settings = obj.settings ? sanitizeSettings(obj.settings) : undefined;
    return { userState, settings };
  },

  /**
   * 将当前错题本导出为排版整洁、可直接打印复习的纯文本讲义
   */
  exportWrongBookText(
    allQuestions: readonly NormalizedQuestion[],
    wrongSet: ReadonlySet<string>,
    notes: Readonly<Record<string, string>>
  ): number {
    const wrongList = allQuestions.filter((q) => wrongSet.has(q.id));
    if (wrongList.length === 0) return 0;

    const lines: string[] = [
      '================================================================',
      `错题本精选复习讲义（共 ${wrongList.length} 题）`,
      `导出时间：${new Date().toLocaleString()}`,
      '================================================================',
      ''
    ];

    wrongList.forEach((q, idx) => {
      lines.push(`${idx + 1}. [${q.qtype} | ${q.gz}] ${q.stem}`);
      q.options.forEach((opt) => {
        const prefix = q.isJudge ? '   - ' : `   ${opt.key}、`;
        lines.push(`${prefix}${opt.text}`);
      });
      lines.push(`   【正确答案】：${q.answer}`);
      if (q.analysis) lines.push(`   【官方解析】：${q.analysis}`);
      if (q.analysisAi) lines.push(`   【AI 解析】：${q.analysisAi}`);
      const noteText = (notes[q.id] || '').trim();
      if (noteText) lines.push(`   【我的笔记】：${noteText}`);
      lines.push('');
    });

    const filename = `错题本复习讲义_${wrongList.length}题_${formatDateTag()}.txt`;
    downloadFile(lines.join('\n'), filename, 'text/plain;charset=utf-8');
    return wrongList.length;
  }
};

