/**
 * 文件夹名称 / 相对路径段校验工具。
 *
 * 用于"上传文件夹"入队前逐段校验目录名、以及新建/重命名文件夹对话框的前端预校验。
 * 规则为最小安全黑名单：拦截 HTML/脚本敏感字符、Windows 非法文件名字符、路径分隔符与控制字符，
 * 以及保留名 '.' / '..' 与 Windows 保留设备名；其余字符（emoji、Unicode 标点、`; + ! ~` 等）一律允许。
 */

/**
 * 禁止字符（最小黑名单）：
 * - `<` `>` `"` `'`：HTML/脚本敏感字符（保留为防 XSS 注入约束）；
 * - `:` `*` `?` `|`：Windows 非法文件名字符（兼容下载落盘/压缩导出）；
 * - `/` `\`：路径分隔符；
 * - 控制字符 \u0000-\u001F（含 \t \n \r）与 \u007F：防响应头/日志注入。
 * 注意：与后端 backend/src/folder/folder.dto.ts 的 FOLDER_NAME_PATTERN 禁止字符集逐字符保持一致
 * （后端为 @Matches 的整串否定匹配 ^[^...]*$）。
 */
export const FOLDER_NAME_FORBIDDEN_CHARS = /[\u0000-\u001F\u007F<>"'\/\\:*?|]/;

/** 特殊保留名称（精确匹配，一律拒绝，防路径穿越） */
export const RESERVED_FOLDER_NAMES = ['.', '..'];

/** Windows 保留设备名前缀（不区分大小写、忽略扩展名，如 con.txt 也拒绝） */
export const WINDOWS_RESERVED_DEVICE_NAMES = [
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
];

/** 单个目录段的最大长度（与后端 255 限制对齐） */
export const MAX_FOLDER_SEGMENT_LENGTH = 255;

/** 将命中的禁止字符格式化为可读文案（控制字符显示为 \uXXXX 转义） */
function describeForbiddenChar(c: string): string {
  const code = c.charCodeAt(0);
  if (code <= 0x1f || code === 0x7f) {
    return `"\\u${code.toString(16).toUpperCase().padStart(4, '0')}"`;
  }
  return `"${c}"`;
}

/**
 * 校验单个目录段名称。
 * @returns 错误文案；合法时返回 null
 */
export function validateFolderSegment(name: string): string | null {
  // 空段 / 纯空白段
  if (name.length === 0) return '目录名不能为空';
  if (name.trim().length === 0) return '目录名不能为纯空白字符';

  // 特殊保留名称：'.' 与 '..' 一律拒绝
  if (RESERVED_FOLDER_NAMES.includes(name)) {
    return `不允许使用保留名称 "${name}"`;
  }

  // 段长度限制
  if (name.length > MAX_FOLDER_SEGMENT_LENGTH) {
    return `目录名长度不能超过 ${MAX_FOLDER_SEGMENT_LENGTH} 个字符`;
  }

  // 显式黑名单字符：给出精确提示（逐个列出命中的非法字符）
  const badChars = [...new Set(name.match(new RegExp(FOLDER_NAME_FORBIDDEN_CHARS.source, 'g')) ?? [])];
  if (badChars.length > 0) {
    return `目录名包含非法字符：${badChars.map(describeForbiddenChar).join(' ')}`;
  }

  // Windows 保留设备名：不区分大小写、忽略扩展名（如 con.txt）
  const baseName = name.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_DEVICE_NAMES.includes(baseName)) {
    return `不允许使用保留名称 "${name}"（Windows 保留设备名）`;
  }

  return null;
}

/** 相对路径逐段校验结果 */
export interface RelativePathValidation {
  ok: boolean;
  /** 首个违规段名称 */
  segment?: string;
  /** 首个违规段在 segments 中的位置 */
  index?: number;
  /** 违规原因文案 */
  reason?: string;
}

/**
 * 逐段校验相对路径（目录段数组），返回首个违规段与位置。
 * segments 为空（根级文件）视为合法。
 */
export function validateRelativePath(segments: string[]): RelativePathValidation {
  for (let i = 0; i < segments.length; i++) {
    const reason = validateFolderSegment(segments[i]);
    if (reason) {
      return { ok: false, segment: segments[i], index: i, reason };
    }
  }
  return { ok: true };
}
