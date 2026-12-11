import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { diskStorage } from 'multer';
import { z } from 'zod';
import { Public, Roles } from '../auth/auth.decorators';
import { type CalibrationPhotoMeta, CalibrationsService } from './calibrations.service';

const CALIBRATION_UPLOADS_DIR = path.resolve(process.cwd(), 'uploads', 'calibrations');
fs.mkdirSync(CALIBRATION_UPLOADS_DIR, { recursive: true });

const createRunSchema = z.object({
  printerId: z.string().min(1),
  materialCode: z.string().min(1).max(24).optional(),
  testType: z.string().min(1).max(48),
  filename: z.string().max(255).optional(),
  status: z.enum(['created', 'printing', 'completed', 'evaluated']).optional(),
  testParamsJson: z.record(z.unknown()).optional(),
});

const evaluateRunSchema = z.object({
  winningValues: z
    .object({
      optimalNozzleTemp: z.number().nullable().optional(),
      optimalBedTemp: z.number().nullable().optional(),
      optimalFlowRatio: z.number().nullable().optional(),
      optimalTopFlowRatio: z.number().nullable().optional(),
      optimalPaK: z.number().nullable().optional(),
      optimalRetractLen: z.number().nullable().optional(),
      optimalRetractSpeed: z.number().nullable().optional(),
      optimalOuterSpeed: z.number().nullable().optional(),
      optimalOuterAccel: z.number().nullable().optional(),
      optimalJerk: z.number().nullable().optional(),
    })
    .optional(),
  evaluatorNotes: z.string().max(2000).optional(),
  applyToProfile: z.boolean().optional(),
});

const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

@Controller('api/calibrations')
export class CalibrationsController {
  constructor(private readonly calibrations: CalibrationsService) {}

  @Get()
  list(@Query('printerId') printerId?: string, @Query('materialCode') materialCode?: string) {
    return this.calibrations.listRuns(printerId, materialCode);
  }

  @Get('profile/:printerId')
  getProfile(@Param('printerId') printerId: string, @Query('materialCode') materialCode = 'PLA') {
    return this.calibrations.getProfile(printerId, materialCode);
  }

  @Roles('admin', 'operator')
  @Post()
  create(@Body() body: unknown) {
    const parsed = createRunSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.calibrations.createRun(parsed.data);
  }

  @Roles('admin', 'operator')
  @Post(':id/photos')
  @UseInterceptors(
    FilesInterceptor('photos', 8, {
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          fs.mkdirSync(CALIBRATION_UPLOADS_DIR, { recursive: true });
          cb(null, CALIBRATION_UPLOADS_DIR);
        },
        filename: (_req, file, cb) => {
          const ext = path.extname(file.originalname || '.jpg').toLowerCase() || '.jpg';
          const safeExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.jpg';
          const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`;
          cb(null, unique);
        },
      }),
      limits: { fileSize: 8 * 1024 * 1024, files: 8 },
      fileFilter: (_req, file, cb) => {
        if (!ALLOWED_IMAGE_MIME.has(file.mimetype)) {
          cb(new BadRequestException(`Unsupported image type: ${file.mimetype}`), false);
          return;
        }
        cb(null, true);
      },
    }),
  )
  async uploadPhotos(
    @Param('id') id: string,
    @UploadedFiles() files: Array<{ filename: string; originalname: string }>,
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException('No image files uploaded');
    }
    const now = new Date().toISOString();
    const metas: CalibrationPhotoMeta[] = files.map((f) => ({
      filename: f.filename,
      url: `/api/calibrations/photos/${encodeURIComponent(f.filename)}`,
      originalName: f.originalname,
      uploadedAt: now,
    }));
    return this.calibrations.addPhotos(id, metas);
  }

  @Public()
  @Get('photos/:filename')
  servePhoto(@Param('filename') filename: string, @Res() res: Response) {
    if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
      throw new BadRequestException('Invalid filename');
    }
    const fullPath = path.join(CALIBRATION_UPLOADS_DIR, filename);
    if (!fs.existsSync(fullPath)) {
      throw new NotFoundException('Photo not found');
    }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(fullPath);
  }

  @Roles('admin', 'operator')
  @Patch(':id/evaluate')
  evaluate(@Param('id') id: string, @Body() body: unknown) {
    const parsed = evaluateRunSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.calibrations.evaluateRun(id, parsed.data);
  }

  @Roles('admin', 'operator')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.calibrations.deleteRun(id);
  }
}
