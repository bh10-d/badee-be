import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import { diskStorage } from 'multer';
import * as path from 'path';
import { CurrentUser, Roles } from '../auth/auth.decorators';
import type { AuthTokenPayload } from '../auth/token.util';
import { getEnv } from '../config/env';
import { SlicerService } from './slicer.service';

interface UploadedStlFile {
  originalname: string;
  path: string;
  size: number;
}

@Controller('api/slicer')
@Roles('admin', 'operator')
export class SlicerController {
  constructor(private readonly slicer: SlicerService) {}

  @Get('status')
  getStatus() {
    return this.slicer.getWorkerStatus();
  }

  @Delete('cache')
  clearCache() {
    return this.slicer.clearCache();
  }

  @Get('history')
  listHistory(@Query('printerId') printerId?: string, @Query('limit') limit?: string) {
    return this.slicer.listHistory(printerId, limit ? Number(limit) : 50);
  }

  @Get('history/:id/gcode')
  getHistoryGcode(@Param('id') id: string) {
    return this.slicer.getHistoryGcode(id);
  }

  @Patch('history/:id/thumbnail')
  updateHistoryThumbnail(
    @Param('id') id: string,
    @Body() body: { thumbnailBase64?: string; qualityScore?: number },
  ) {
    return this.slicer.updateHistoryMetadata(id, body ?? {});
  }

  @Delete('history/:id')
  deleteHistory(@Param('id') id: string) {
    return this.slicer.deleteHistoryRecord(id);
  }

  /**
   * High-throughput binary multipart upload: streams .stl files directly to SSD spool
   * (0 bytes of STL held in V8 heap, 33% less bandwidth than base64 JSON).
   */
  @Post('jobs/upload')
  @UseInterceptors(
    FilesInterceptor('files', 32, {
      limits: { fileSize: 300 * 1024 * 1024, files: 32 },
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          const dir = path.resolve(getEnv().SLICER_SPOOL_DIR, 'in');
          fs.mkdirSync(dir, { recursive: true });
          cb(null, dir);
        },
        filename: (_req, file, cb) => {
          const safe = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
          cb(null, `up_${Date.now()}_${randomBytes(4).toString('hex')}_${safe}`);
        },
      }),
    }),
  )
  uploadJob(
    @UploadedFiles() files: UploadedStlFile[],
    @Body() body: { printerId?: unknown; settings?: unknown; replaceQueued?: unknown },
    @CurrentUser() user: AuthTokenPayload,
  ) {
    return this.slicer.createSliceJobFromMultipart(files ?? [], body ?? {}, user);
  }

  @Post('jobs')
  createJob(@Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.slicer.createSliceJob(body, user);
  }

  @Get('jobs/:id')
  getJob(@Param('id') id: string) {
    return this.slicer.getJob(id);
  }

  @Get('jobs/:id/gcode')
  getJobGcode(@Param('id') id: string) {
    return this.slicer.getJobGcode(id);
  }

  @Post('jobs/:id/queue')
  queueJob(@Param('id') id: string) {
    return this.slicer.sendJobToQueue(id);
  }

  @Post('jobs/:id/print')
  printJob(
    @Param('id') id: string,
    @Body()
    body:
      | {
          slotIndex?: unknown;
          amsMapping?: unknown;
          autoLevel?: unknown;
          timelapse?: unknown;
          flowCali?: unknown;
          vibrationCali?: unknown;
          useAms?: unknown;
        }
      | undefined,
    @CurrentUser() user: AuthTokenPayload,
  ) {
    const rawSlot = Number(body?.slotIndex);
    const slotIndex = Number.isInteger(rawSlot) && rawSlot >= 0 && rawSlot <= 15 ? rawSlot : 0;
    const amsMapping = Array.isArray(body?.amsMapping)
      ? body!.amsMapping.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= -1 && n <= 15)
      : undefined;
    return this.slicer.printJobNow(id, user, {
      slotIndex,
      amsMapping: amsMapping && amsMapping.length > 0 ? amsMapping : undefined,
      autoLevel: body?.autoLevel !== false,
      timelapse: body?.timelapse === true,
      flowCali: body?.flowCali === true,
      vibrationCali: body?.vibrationCali === true,
      useAms: body?.useAms !== false,
    });
  }
}
