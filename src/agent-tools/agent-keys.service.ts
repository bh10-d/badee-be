import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { AgentKeyScope } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import type { Request } from 'express';
import { verifyToken } from '../auth/token.util';
import { getEnv } from '../config/env';
import { PrismaService } from '../database/prisma.service';
import { createAgentKeySchema, hasRequiredAgentScope } from './agent-tools.catalog';

export interface AuthenticatedAgentActor {
  actorType: 'user' | 'api_key';
  actorId: string;
  actorName: string;
  scope: AgentKeyScope;
}

@Injectable()
export class AgentKeysService {
  constructor(private readonly prisma: PrismaService) {}

  private hashKey(rawKey: string): string {
    return createHash('sha256').update(rawKey).digest('hex');
  }

  /**
   * Authenticates an `/api/agent/tools` call via EITHER:
   * 1. Scoped Agent API Key (`X-Agent-Key: badee_ag_...` or `Authorization: Bearer badee_ag_...`)
   * 2. Staff JWT (`Authorization: Bearer <jwt>` where role is `admin` or `operator`)
   */
  async authenticateRequest(req: Request): Promise<AuthenticatedAgentActor> {
    const xAgentKey = String(req.headers['x-agent-key'] ?? '').trim();
    const authHeader = String(req.headers.authorization ?? '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    const candidateApiKey = xAgentKey || (bearer.startsWith('badee_ag_') ? bearer : '');
    if (candidateApiKey) {
      const keyHash = this.hashKey(candidateApiKey);
      const record = await this.prisma.agentApiKey.findUnique({ where: { keyHash } });
      if (!record?.isActive) {
        throw new UnauthorizedException('Invalid or revoked Agent API Key');
      }
      // Best-effort update lastUsedAt without delaying the tool response
      void this.prisma.agentApiKey
        .update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);

      return {
        actorType: 'api_key',
        actorId: record.id,
        actorName: record.name,
        scope: record.scope,
      };
    }

    if (bearer) {
      const payload = verifyToken(bearer, getEnv().JWT_SECRET);
      if (!payload) {
        throw new UnauthorizedException('Invalid or expired JWT token');
      }
      if (payload.role !== 'admin' && payload.role !== 'operator') {
        throw new ForbiddenException('Agent tools require admin/operator role or scoped Agent API Key');
      }
      return {
        actorType: 'user',
        actorId: payload.sub,
        actorName: payload.name || payload.email,
        scope: 'advisor',
      };
    }

    throw new UnauthorizedException('Missing X-Agent-Key or Staff Bearer JWT');
  }

  assertScope(actor: AuthenticatedAgentActor, required: AgentKeyScope): void {
    if (!hasRequiredAgentScope(actor.scope, required)) {
      throw new ForbiddenException(
        `Agent scope "${actor.scope}" is insufficient; tool requires "${required}"`,
      );
    }
  }

  async listKeys() {
    const rows = await this.prisma.agentApiKey.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        scope: true,
        isActive: true,
        lastUsedAt: true,
        createdAt: true,
      },
    });
    return rows.map((r) => ({
      ...r,
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async createKey(raw: unknown) {
    const parsed = createAgentKeySchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const rawSecret = `badee_ag_${randomBytes(24).toString('base64url')}`;
    const keyPrefix = rawSecret.slice(0, 16);
    const keyHash = this.hashKey(rawSecret);

    const created = await this.prisma.agentApiKey.create({
      data: {
        name: parsed.data.name,
        keyPrefix,
        keyHash,
        scope: parsed.data.scope as AgentKeyScope,
      },
    });

    return {
      id: created.id,
      name: created.name,
      keyPrefix: created.keyPrefix,
      scope: created.scope,
      isActive: created.isActive,
      createdAt: created.createdAt.toISOString(),
      /** Returned ONCE at creation — never stored in plaintext */
      apiKey: rawSecret,
    };
  }

  async revokeKey(id: string) {
    const existing = await this.prisma.agentApiKey.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Agent API Key "${id}" not found`);
    await this.prisma.agentApiKey.update({ where: { id }, data: { isActive: false } });
    return { revoked: true, id };
  }

  async deleteKey(id: string) {
    const existing = await this.prisma.agentApiKey.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Agent API Key "${id}" not found`);
    await this.prisma.agentApiKey.delete({ where: { id } });
    return { deleted: true, id };
  }

  async listAuditLogs(limit = 50) {
    const take = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = await this.prisma.agentToolAuditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take,
    });
    return rows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
