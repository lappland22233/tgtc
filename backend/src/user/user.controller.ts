import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, ParseUUIDPipe, Req, HttpException, HttpStatus, Optional } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UserService } from './user.service';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { User, UserRole } from '../common/entities/user.entity';
import { CreateUserDto, UpdateRoleDto, BanUserDto, ChangePasswordDto } from './user.dto';
import type { Request } from 'express';
import { RateLimitService } from '../common/services/rate-limit.service';
import { getClientIp } from '../common/utils/client-ip';

@Controller('users')
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class UserController {
  constructor(
    private userService: UserService,
    @Optional() private readonly rateLimitService?: RateLimitService,
  ) {}

  @Get()
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async findAll(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('search') search?: string,
  ) {
    // 防御非数字分页参数：Number('abc')=NaN 会传入 .skip(NaN) 致非法 SQL（500）
    const parsedPage = parseInt(String(page), 10);
    const parsedLimit = parseInt(String(limit), 10);
    return this.userService.findAll(
      Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1,
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 20,
      search,
    );
  }

  @Get('me/stats')
  async getMyStats(@CurrentUser() user: User, @Query('todayStart') todayStart?: string) {
    // 可选 todayStart（ISO 时间）：以客户端本地“今日零点”为口径统计今日上传，
    // 避免服务器时区与用户时区不一致导致跨日错位；未提供或缺省时用服务器本地日边界。
    let todayStartDate: Date | undefined;
    if (todayStart) {
      const parsed = new Date(todayStart);
      if (!Number.isNaN(parsed.getTime())) todayStartDate = parsed;
    }
    return this.userService.getUserStats(user.id, { todayStart: todayStartDate });
  }

  @Get(':id')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.userService.findOne(id);
  }

  @Post()
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async create(
    @Body() dto: CreateUserDto,
    @CurrentUser() requester: User,
  ) {
    return this.userService.create(dto, requester);
  }

  @Put(':id/role')
  @Roles(UserRole.SUPER_ADMIN)
  async updateRole(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRoleDto,
    @CurrentUser() user: User,
  ) {
    await this.userService.updateRole(id, dto.role, user);
    return { message: '角色更新成功' };
  }

  @Put(':id/ban')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async banUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BanUserDto,
    @CurrentUser() requester: User,
  ) {
    await this.userService.banUser(id, dto.isBanned, requester);
    return { message: dto.isBanned ? '用户已封禁' : '用户已解封' };
  }

  @Put('me/password')
  async changePassword(
    @CurrentUser() user: User,
    @Body() dto: ChangePasswordDto,
    @Req() req?: Request,
  ) {
    if (this.rateLimitService) {
      const ip = req ? getClientIp(req) : 'unknown';
      const [userLimit, ipLimit] = await Promise.all([
        this.rateLimitService.checkAndIncrement(
          `change-password:user:${user.id}`,
          'change_password',
          5,
          15 * 60 * 1000,
          15 * 60 * 1000,
        ),
        this.rateLimitService.checkAndIncrement(
          `change-password:ip:${ip}`,
          'change_password_ip',
          20,
          15 * 60 * 1000,
          15 * 60 * 1000,
        ),
      ]);
      if (!userLimit.allowed || !ipLimit.allowed) {
        const waitMinutes = Math.max(userLimit.waitMinutes ?? 0, ipLimit.waitMinutes ?? 0) || 1;
        throw new HttpException(`密码修改尝试过于频繁，请 ${waitMinutes} 分钟后重试`, HttpStatus.TOO_MANY_REQUESTS);
      }
    }
    await this.userService.changePassword(user.id, dto.oldPassword, dto.newPassword);
    return { message: '密码修改成功' };
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async delete(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() requester: User) {
    await this.userService.delete(id, requester);
    return { message: '用户已删除' };
  }
}
