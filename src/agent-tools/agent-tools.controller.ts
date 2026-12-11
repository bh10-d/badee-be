import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { Public, Roles } from '../auth/auth.decorators';
import { DatasetStorageService } from '../dataset/dataset-storage.service';
import { AgentKeysService } from './agent-keys.service';
import { AgentToolsService } from './agent-tools.service';

@Controller('api/agent')
export class AgentToolsController {
  constructor(
    private readonly tools: AgentToolsService,
    private readonly keys: AgentKeysService,
    private readonly storage: DatasetStorageService,
  ) {}

  /**
   * Tool Discovery endpoint — returns OpenAI/Gemini/Anthropic compatible JSON Schemas
   * plus explicit Phase 2 deferred execute tools list.
   */
  @Public()
  @Get('tools')
  async getToolsCatalog(@Req() req: Request) {
    await this.keys.authenticateRequest(req);
    return this.tools.getCatalog();
  }

  /** Parallel multi-tool batch execution (up to 8 tools per round-trip). */
  @Public()
  @Post('tools/batch')
  async invokeBatch(@Body() body: unknown, @Req() req: Request) {
    const actor = await this.keys.authenticateRequest(req);
    return this.tools.invokeBatch(body, actor);
  }

  /** Invoke a single tool by name with Zod/JSON-Schema payload discipline & audit logging. */
  @Public()
  @Post('tools/:toolName')
  async invokeSingleTool(
    @Param('toolName') toolName: string,
    @Body() body: Record<string, unknown> | undefined,
    @Req() req: Request,
  ) {
    const actor = await this.keys.authenticateRequest(req);
    return this.tools.invokeTool(toolName, body, actor);
  }

  /** Serve a captured live snapshot JPEG to authenticated staff or Agent API key callers. */
  @Public()
  @Get('snapshots/:filename')
  async getSnapshotFile(@Param('filename') filename: string, @Req() req: Request, @Res() res: Response) {
    await this.keys.authenticateRequest(req);
    if (!/^snap-[a-zA-Z0-9_-]+-\d+\.jpg$/.test(filename)) {
      throw new BadRequestException('Invalid snapshot filename');
    }
    const target = this.storage.resolveSafeFilePath(
      path.join(this.storage.getStorageRoot(), 'snapshots', filename),
    );
    if (!fs.existsSync(target)) {
      res.status(404).end('Snapshot not found');
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=60');
    fs.createReadStream(target).pipe(res);
  }

  // ==================== ADMIN MANAGEMENT: AGENT API KEYS & AUDIT LOGS ====================

  @Roles('admin')
  @Get('keys')
  listKeys() {
    return this.keys.listKeys();
  }

  @Roles('admin')
  @Post('keys')
  createKey(@Body() body: unknown) {
    return this.keys.createKey(body);
  }

  @Roles('admin')
  @Post('keys/:id/revoke')
  revokeKey(@Param('id') id: string) {
    return this.keys.revokeKey(id);
  }

  @Roles('admin')
  @Delete('keys/:id')
  deleteKey(@Param('id') id: string) {
    return this.keys.deleteKey(id);
  }

  @Roles('admin', 'operator')
  @Get('audit-logs')
  listAuditLogs(@Query('limit') limit?: string) {
    return this.keys.listAuditLogs(limit ? Number(limit) : 50);
  }
}
