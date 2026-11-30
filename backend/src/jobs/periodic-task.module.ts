import { Global, Module } from '@nestjs/common';
import { PeriodicTaskRegistry } from './periodic-task.registry';

/** 零依赖全局模块：任何模块都可注入周期任务注册点，不引入模块环 */
@Global()
@Module({
  providers: [PeriodicTaskRegistry],
  exports: [PeriodicTaskRegistry],
})
export class PeriodicTaskModule {}