import {
  BadRequestException,
  ConflictException,
  type ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../database/prisma.service';
import { AuthGuard } from './auth.guard';
import { AuthService, type UserAccessChangeEvent } from './auth.service';
import { hashPassword, verifyPassword } from './password.util';
import { signToken } from './token.util';

interface MockUserRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'operator' | 'renter';
  isActive: boolean;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

describe('AuthService & AuthGuard security audit', () => {
  let users: MockUserRow[];
  let prismaMock: {
    user: {
      findUnique: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
  };
  let service: AuthService;

  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
    process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_12345';
    process.env.CREDENTIALS_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4);

    users = [
      {
        id: 'u-admin',
        email: 'admin@farm.local',
        name: 'Farm Admin',
        role: 'admin',
        isActive: true,
        passwordHash: hashPassword('OldPass123!'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        id: 'u-op',
        email: 'operator@farm.local',
        name: 'Shift Operator',
        role: 'operator',
        isActive: true,
        passwordHash: hashPassword('OpPass123!'),
        createdAt: new Date('2026-01-02T00:00:00Z'),
        updatedAt: new Date('2026-01-02T00:00:00Z'),
      },
      {
        id: 'u-renter',
        email: 'guest@client.local',
        name: 'Guest Renter',
        role: 'renter',
        isActive: true,
        passwordHash: hashPassword('GuestPass123!'),
        createdAt: new Date('2026-01-03T00:00:00Z'),
        updatedAt: new Date('2026-01-03T00:00:00Z'),
      },
    ];

    prismaMock = {
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id?: string; email?: string } }) => {
          return (
            users.find(
              (u) =>
                (where.id !== undefined && u.id === where.id) ||
                (where.email !== undefined && u.email === where.email),
            ) ?? null
          );
        }),
        create: vi.fn(
          async ({ data }: { data: Omit<MockUserRow, 'id' | 'isActive' | 'createdAt' | 'updatedAt'> }) => {
            const created: MockUserRow = {
              id: `u-new-${users.length + 1}`,
              ...data,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            users.push(created);
            return created;
          },
        ),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<MockUserRow> }) => {
          const idx = users.findIndex((u) => u.id === where.id);
          if (idx < 0) throw new Error('User not found');
          users[idx] = { ...users[idx], ...data, updatedAt: new Date() };
          return users[idx];
        }),
      },
    };

    service = new AuthService(prismaMock as unknown as PrismaService);
  });

  it('updates profile name & email, re-issues JWT, and rejects privilege field injection via .strict()', async () => {
    await expect(
      service.updateProfile('u-renter', { name: 'Attacker', role: 'admin' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.updateProfile('u-renter', { name: 'Attacker', isActive: true }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const res = await service.updateProfile('u-admin', {
      name: 'Hieu Lead',
      email: 'Hieu@Farm.Local',
    });
    expect(res.user.name).toBe('Hieu Lead');
    expect(res.user.email).toBe('hieu@farm.local');
    expect(typeof res.accessToken).toBe('string');
    expect(res.accessToken.length).toBeGreaterThan(20);
  });

  it('rejects updating email to one already taken by another user', async () => {
    await expect(service.updateProfile('u-admin', { email: 'operator@farm.local' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('verifies current password and hashes new password on changePassword', async () => {
    await expect(
      service.changePassword('u-admin', {
        currentPassword: 'WrongPassword!',
        newPassword: 'NewStrongPass99!',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(
      service.changePassword('u-admin', {
        currentPassword: 'OldPass123!',
        newPassword: 'OldPass123!',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const ok = await service.changePassword('u-admin', {
      currentPassword: 'OldPass123!',
      newPassword: 'NewStrongPass99!',
    });
    expect(ok).toEqual({ updated: true });
    expect(verifyPassword('NewStrongPass99!', users[0].passwordHash)).toBe(true);
    expect(verifyPassword('OldPass123!', users[0].passwordHash)).toBe(false);
  });

  it('blocks every API bypass vector on dedicated customer & system endpoints', async () => {
    // Customer creation endpoint NEVER accepts a role key
    await expect(
      service.createCustomerUser({
        name: 'Fake Admin',
        email: 'fake@client.local',
        password: 'Password123!',
        role: 'admin',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const createdGuest = await service.createCustomerUser({
      name: 'Real Guest',
      email: 'real@client.local',
      password: 'Password123!',
    });
    expect(createdGuest.role).toBe('renter');

    // Customer update endpoint rejects ANY role field via .strict() and rejects targeting staff
    await expect(service.updateCustomerUser('u-renter', { role: 'admin' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    await expect(
      service.updateCustomerUser('u-renter', { role: 'operator', isActive: true }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(service.updateCustomerUser('u-op', { isActive: false })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    // System creation endpoint rejects creating a renter
    await expect(
      service.createSystemUser({
        name: 'Wrong',
        email: 'wrong@farm.local',
        password: 'Password123!',
        role: 'renter',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // System update endpoint rejects targeting a customer AND blocks self-lock/self-demote
    await expect(
      service.updateSystemUser('u-admin', 'u-renter', { role: 'operator' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(service.updateSystemUser('u-admin', 'u-admin', { isActive: false })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    await expect(service.updateSystemUser('u-admin', 'u-admin', { role: 'operator' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    // Legacy generic update endpoint ALSO enforces identical isolation
    await expect(service.updateUserByAdmin('u-admin', 'u-renter', { role: 'admin' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    await expect(service.updateUserByAdmin('u-admin', 'u-op', { role: 'renter' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    // Emits accessChanged event when disabling a customer or changing a staff role
    const events: UserAccessChangeEvent[] = [];
    const unsubscribe = service.onAccessChanged((ev) => events.push(ev));

    const disabledGuest = await service.updateCustomerUser('u-renter', { isActive: false });
    expect(disabledGuest.role).toBe('renter');
    expect(disabledGuest.isActive).toBe(false);

    const promotedOp = await service.updateSystemUser('u-admin', 'u-op', { role: 'admin' });
    expect(promotedOp.role).toBe('admin');

    unsubscribe();
    expect(events).toEqual([
      { userId: 'u-renter', reason: 'disabled' },
      { userId: 'u-op', reason: 'role_changed' },
    ]);
  });

  it('AuthGuard rejects disabled users and stale demoted-admin JWTs using live DB state', async () => {
    const makeCtx = (token: string, requiredRoles?: Array<'admin' | 'operator' | 'renter'>) => {
      const req: { headers: Record<string, string>; user?: unknown } = {
        headers: { authorization: `Bearer ${token}` },
      };
      const reflector = {
        getAllAndOverride: vi.fn((key: string) => {
          if (key === 'isPublic') return false;
          if (key === 'roles') return requiredRoles;
          return undefined;
        }),
      } as unknown as Reflector;
      const ctx = {
        getHandler: () => ({}),
        getClass: () => ({}),
        switchToHttp: () => ({ getRequest: () => req }),
      } as unknown as ExecutionContext;
      return { guard: new AuthGuard(reflector, prismaMock as unknown as PrismaService), ctx, req };
    };

    // 1. Disabled renter with valid non-expired JWT must be rejected immediately (401)
    const guestJwt = signToken(
      { sub: 'u-renter', email: 'guest@client.local', name: 'Guest Renter', role: 'renter' },
      process.env.JWT_SECRET!,
      3600,
    );
    users[2].isActive = false;
    const disabledCheck = makeCtx(guestJwt);
    await expect(disabledCheck.guard.canActivate(disabledCheck.ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    // 2. Demoted admin holding an old JWT claiming role=admin must be blocked on @Roles('admin') (403)
    const staleAdminJwt = signToken(
      { sub: 'u-op', email: 'operator@farm.local', name: 'Shift Operator', role: 'admin' },
      process.env.JWT_SECRET!,
      3600,
    );
    const demotedCheck = makeCtx(staleAdminJwt, ['admin']);
    await expect(demotedCheck.guard.canActivate(demotedCheck.ctx)).rejects.toBeInstanceOf(ForbiddenException);

    // 3. Same user IS allowed on @Roles('operator') and req.user carries the live DB role
    const liveOpCheck = makeCtx(staleAdminJwt, ['operator']);
    await expect(liveOpCheck.guard.canActivate(liveOpCheck.ctx)).resolves.toBe(true);
    expect((liveOpCheck.req.user as { role: string }).role).toBe('operator');
  });
});
