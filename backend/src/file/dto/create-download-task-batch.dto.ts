import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsOptional, IsUUID } from 'class-validator';
import { Transform } from 'class-transformer';

/** 批量下载任务创建参数；实际批大小还受动态配置 FILE_DOWNLOAD_MAX_BATCH_FILES 限制。 */
export class CreateDownloadTaskBatchDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  fileIds: string[];

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  nocache?: boolean;
}
