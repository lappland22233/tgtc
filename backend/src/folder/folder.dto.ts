import { IsString, MaxLength, IsOptional, IsUUID, IsBoolean, IsNotEmpty, Matches, IsInt, Min, Max } from 'class-validator';
import { Transform as ClassTransform } from 'class-transformer';

/**
 * 名称最小黑名单（不再使用字符白名单）：整串匹配不含以下禁止字符即通过。
 * - `<` `>` `"` `'`：HTML/脚本敏感字符，保留为显式防 XSS 注入约束；
 * - `:` `*` `?` `|` `"` `<` `>`：Windows 非法文件名字符（下载落盘/压缩导出兼容）；
 * - `/` `\`：路径分隔符，防路径穿越与跨平台兼容；
 * - 控制字符（\u0000-\u001F 含 \t \n \r、\u007F）：防响应头/日志注入。
 * 其余字符一律允许（emoji、Unicode 标点、`; + ! ~` 等）。
 * 保留名称（'.'/'..' 与 Windows 设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9）
 * 能通过字符集校验，由服务层 assertFolderNameAllowed 拒绝。
 * 注意：@Matches 要求 test() 返回 true，故使用否定字符类的整串匹配（^[^...]*$）；
 * @Matches 校验的是 class-transformer 处理后的值，下方 Transform 已先 trim，
 * 故首尾空格不会误伤也不会漏检。
 * 禁止字符集必须与前端 frontend/src/utils/folder-name.ts 的 FOLDER_NAME_FORBIDDEN_CHARS 逐字符一致。
 */
const FOLDER_NAME_PATTERN = /^[^\u0000-\u001F\u007F<>"'\/\\:*?|]*$/;
const FOLDER_NAME_MESSAGE = '文件夹名称包含非法字符';

export class CreateFolderDto {
  @IsString()
  @IsNotEmpty({ message: '文件夹名称不能为空' })
  @ClassTransform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Matches(FOLDER_NAME_PATTERN, { message: FOLDER_NAME_MESSAGE })
  @MaxLength(255)
  name: string;

  /** 父文件夹 ID；省略或 null 表示在网盘根目录创建 */
  @IsOptional()
  @IsUUID('4')
  parentId?: string | null;
}

export class RenameFolderDto {
  @IsString()
  @IsNotEmpty({ message: '文件夹名称不能为空' })
  @ClassTransform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Matches(FOLDER_NAME_PATTERN, { message: FOLDER_NAME_MESSAGE })
  @MaxLength(255)
  name: string;
}

export class MoveFolderDto {
  /** 新的父文件夹 ID；null 表示移动到网盘根目录 */
  @IsOptional()
  @IsUUID('4')
  parentId?: string | null;
}

export class MoveFileDto {
  /** 目标文件夹 ID；null 表示移动到网盘根目录 */
  @IsOptional()
  @IsUUID('4')
  folderId?: string | null;
}

export class RenameFileDto {
  /**
   * 新的文件显示名（originalName）。
   * 与文件夹名共用同一最小黑名单：拦截 `< > " '`（防 XSS 注入）、`: * ? |`（Windows
   * 非法文件名字符，防下载落盘/压缩导出失败）、`/ \`（路径穿越）与控制字符（防响应头注入）；
   * 其余字符（emoji、`; + ! ~` 等）允许。
   */
  @IsString()
  @IsNotEmpty({ message: '文件名不能为空' })
  @ClassTransform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Matches(FOLDER_NAME_PATTERN, { message: '文件名包含非法字符' })
  @MaxLength(255)
  newOriginalName: string;
}

export class CopyFileDto {
  /** 目标文件夹 ID；null 表示复制到网盘根目录 */
  @IsOptional()
  @IsUUID('4')
  folderId?: string | null;
}

export class ListContentsQueryDto {
  /** 父文件夹 ID；省略表示根目录 */
  @IsOptional()
  @IsUUID('4')
  parentId?: string | null;

  @IsOptional()
  @ClassTransform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeDeleted?: boolean;

  /**
   * C-09：文件分页。省略时保持历史行为（返回该目录全部文件），
   * 传 page/limit 时只取一页并附带 total，供大目录按需加载。
   * 子文件夹数量天然有限，始终全量返回。
   */
  @IsOptional()
  @ClassTransform(({ value }) => (value === undefined || value === '' ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @ClassTransform(({ value }) => (value === undefined || value === '' ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
