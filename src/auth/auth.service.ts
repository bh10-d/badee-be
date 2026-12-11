import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import type { UserRole } from '@prisma/client';
import { EventEmitter } from 'events';
import { z } from 'zod';
import { getEnv } from '../config/env';
import { PrismaService } from '../database/prisma.service';
import { hashPassword, verifyPassword } from './password.util';
import { signToken } from './token.util';

export interface UserAccessChangeEvent {
  userId: string;
  reason: 'disabled' | 'role_changed';
}

const loginSchema = z
  .object({
    email: z.string().trim().email(),
    password: z.string().min(1).max(128),
  })
  .strict();

const createUserSchema = z
  .object({
    email: z.string().trim().email().max(160),
    name: z.string().trim().min(2).max(100),
    password: z.string().min(8).max(128),
    role: z.enum(['admin', 'operator', 'renter']).default('renter'),
  })
  .strict();

const createSystemUserSchema = z
  .object({
    email: z.string().trim().email().max(160),
    name: z.string().trim().min(2).max(100),
    password: z.string().min(8).max(128),
    role: z.enum(['admin', 'operator']).default('operator'),
  })
  .strict();

/** Customer accounts NEVER accept a `role` field — always forced to `renter` on the server. */
const createCustomerUserSchema = z
  .object({
    email: z.string().trim().email().max(160),
    name: z.string().trim().min(2).max(100),
    password: z.string().min(8).max(128),
  })
  .strict();

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    email: z.string().trim().email().max(160).optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.email !== undefined, {
    message: 'At least one field (name or email) must be provided',
  });

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: z.string().min(8).max(128),
  })
  .strict();

const updateSystemUserSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    role: z.enum(['admin', 'operator']).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.role !== undefined || v.isActive !== undefined, {
    message: 'No system user fields specified to update',
  });

/** Customer update schema deliberately omits `role` — any injected `role` key fails with 400. */
const updateCustomerUserSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.isActive !== undefined, {
    message: 'No customer fields specified to update',
  });

const updateUserAdminSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    role: z.enum(['admin', 'operator']).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.role !== undefined || v.isActive !== undefined, {
    message: 'No user fields specified to update',
  });

const SAFE_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private readonly accessEvents = new EventEmitter();

  constructor(private readonly prisma: PrismaService) {}

  onAccessChanged(listener: (event: UserAccessChangeEvent) => void): () => void {
    this.accessEvents.on('accessChanged', listener);
    return () => {
      this.accessEvents.off('accessChanged', listener);
    };
  }

  private emitAccessChanged(event: UserAccessChangeEvent): void {
    this.accessEvents.emit('accessChanged', event);
  }

  async onModuleInit(): Promise<void> {
    const count = await this.prisma.user.count();
    if (count === 0) {
      const env = getEnv();
      await this.prisma.user.create({
        data: {
          email: env.ADMIN_EMAIL.toLowerCase(),
          name: 'Farm Administrator',
          passwordHash: hashPassword(env.ADMIN_PASSWORD),
          role: 'admin',
        },
      });
      this.logger.log(`Seeded initial admin user: ${env.ADMIN_EMAIL}`);
    }
  }

  async login(raw: unknown) {
    const parsed = loginSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException('Invalid email or password format');
    }
    const email = parsed.data.email.toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user?.isActive || !verifyPassword(parsed.data.password, user.passwordHash)) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const env = getEnv();
    const accessToken = signToken(
      {
        sub: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      env.JWT_SECRET,
      env.JWT_TTL_SEC,
    );

    return {
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        isActive: user.isActive,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
    };
  }

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: SAFE_USER_SELECT,
    });
    if (!user?.isActive) {
      throw new UnauthorizedException('Account is inactive or no longer exists');
    }
    return user;
  }

  async updateProfile(userId: string, raw: unknown) {
    const parsed = updateProfileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const current = await this.prisma.user.findUnique({
      where: { id: userId },
      select: SAFE_USER_SELECT,
    });
    if (!current?.isActive) {
      throw new UnauthorizedException('Account is inactive or no longer exists');
    }

    const nextEmail = parsed.data.email?.toLowerCase();
    if (nextEmail && nextEmail !== current.email) {
      const conflict = await this.prisma.user.findUnique({
        where: { email: nextEmail },
        select: { id: true },
      });
      if (conflict && conflict.id !== userId) {
        throw new ConflictException(`Email ${nextEmail} is already in use`);
      }
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(nextEmail !== undefined ? { email: nextEmail } : {}),
      },
      select: SAFE_USER_SELECT,
    });

    const env = getEnv();
    const accessToken = signToken(
      {
        sub: updated.id,
        email: updated.email,
        name: updated.name,
        role: updated.role,
      },
      env.JWT_SECRET,
      env.JWT_TTL_SEC,
    );

    return { accessToken, user: updated };
  }

  async changePassword(userId: string, raw: unknown) {
    const parsed = changePasswordSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const { currentPassword, newPassword } = parsed.data;
    if (currentPassword === newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.isActive) {
      throw new UnauthorizedException('Account is inactive or no longer exists');
    }
    if (!verifyPassword(currentPassword, user.passwordHash)) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: hashPassword(newPassword) },
    });

    return { updated: true };
  }

  async listUsers() {
    return this.prisma.user.findMany({
      select: SAFE_USER_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listSystemUsers() {
    return this.prisma.user.findMany({
      where: { role: { in: ['admin', 'operator'] } },
      select: SAFE_USER_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listCustomerUsers() {
    return this.prisma.user.findMany({
      where: { role: 'renter' },
      select: SAFE_USER_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  private async insertUserRecord(dto: { email: string; name: string; password: string; role: UserRole }) {
    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(`User with email ${email} already exists`);
    }

    return this.prisma.user.create({
      data: {
        email,
        name: dto.name,
        passwordHash: hashPassword(dto.password),
        role: dto.role,
      },
      select: SAFE_USER_SELECT,
    });
  }

  async createSystemUser(raw: unknown) {
    const parsed = createSystemUserSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    return this.insertUserRecord({
      ...parsed.data,
      role: parsed.data.role as UserRole,
    });
  }

  async createCustomerUser(raw: unknown) {
    const parsed = createCustomerUserSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    return this.insertUserRecord({
      ...parsed.data,
      role: 'renter',
    });
  }

  async updateSystemUser(actorId: string, targetUserId: string, raw: unknown) {
    const parsed = updateSystemUserSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: SAFE_USER_SELECT,
    });
    if (!target) {
      throw new NotFoundException(`User ${targetUserId} not found`);
    }
    if (target.role === 'renter') {
      throw new ForbiddenException('Customer accounts cannot be managed through system staff endpoints');
    }

    if (actorId === targetUserId) {
      if (parsed.data.isActive === false) {
        throw new ForbiddenException('You cannot deactivate your own account');
      }
      if (parsed.data.role && parsed.data.role !== 'admin') {
        throw new ForbiddenException('You cannot demote your own administrator role');
      }
    }

    const updated = await this.prisma.user.update({
      where: { id: targetUserId },
      data: {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.role !== undefined ? { role: parsed.data.role as UserRole } : {}),
        ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
      },
      select: SAFE_USER_SELECT,
    });

    if (parsed.data.isActive === false) {
      this.emitAccessChanged({ userId: targetUserId, reason: 'disabled' });
    } else if (parsed.data.role !== undefined && parsed.data.role !== target.role) {
      this.emitAccessChanged({ userId: targetUserId, reason: 'role_changed' });
    }

    return updated;
  }

  async updateCustomerUser(targetUserId: string, raw: unknown) {
    const parsed = updateCustomerUserSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: SAFE_USER_SELECT,
    });
    if (!target) {
      throw new NotFoundException(`Customer ${targetUserId} not found`);
    }
    if (target.role !== 'renter') {
      throw new ForbiddenException('System staff accounts cannot be modified through customer endpoints');
    }

    const updated = await this.prisma.user.update({
      where: { id: targetUserId },
      data: {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
      },
      select: SAFE_USER_SELECT,
    });

    if (parsed.data.isActive === false) {
      this.emitAccessChanged({ userId: targetUserId, reason: 'disabled' });
    }

    return updated;
  }

  async updateUserByAdmin(actorId: string, targetUserId: string, raw: unknown) {
    const parsed = updateUserAdminSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: SAFE_USER_SELECT,
    });
    if (!target) {
      throw new NotFoundException(`User ${targetUserId} not found`);
    }

    if (target.role === 'renter') {
      if (parsed.data.role !== undefined) {
        throw new ForbiddenException('Customer accounts are locked to the renter role and cannot be changed');
      }
      return this.updateCustomerUser(targetUserId, {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
      });
    }

    return this.updateSystemUser(actorId, targetUserId, parsed.data);
  }

  async createUser(raw: unknown) {
    const parsed = createUserSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    return this.insertUserRecord({
      ...parsed.data,
      role: parsed.data.role as UserRole,
    });
  }
}
