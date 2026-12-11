import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, Roles } from '../auth/auth.decorators';
import type { AuthTokenPayload } from '../auth/token.util';
import { RateLimit } from '../common/rate-limit.guard';
import { BedVisionService } from './bed-vision.service';
import { FarmLoopPresetsService } from './farmloop-presets.service';
import { FarmLoopProcessorService } from './farmloop-processor.service';

@Roles('admin', 'operator')
@Controller('api/farmloop')
export class FarmLoopController {
  constructor(
    private readonly processor: FarmLoopProcessorService,
    private readonly presets: FarmLoopPresetsService,
    private readonly bedVision: BedVisionService,
  ) {}

  @Post('inspect')
  @RateLimit(30, 60_000)
  inspect(@Body() body: unknown) {
    return this.processor.inspectFile(body);
  }

  @Post('preview-gcode')
  previewGcode(@Body() body: unknown) {
    return this.processor.previewGcode(body);
  }

  @Post('process')
  @RateLimit(20, 60_000)
  process(@Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.processor.processBatch(body, user);
  }

  @Get('presets')
  listPresets(@Query('brand') brand?: string, @Query('model') model?: string) {
    return this.presets.list({ brand, model });
  }

  @Post('presets')
  createPreset(@Body() body: unknown) {
    return this.presets.create(body);
  }

  @Patch('presets/:id')
  updatePreset(@Param('id') id: string, @Body() body: unknown) {
    return this.presets.update(id, body);
  }

  @Delete('presets/:id')
  removePreset(@Param('id') id: string) {
    return this.presets.remove(id);
  }

  // ==================== CAMERA DIRTY-BED VISION ====================

  @Get('vision/:printerId')
  getVisionStatus(@Param('printerId') printerId: string) {
    return this.bedVision.getVisionStatus(printerId);
  }

  @Patch('vision/:printerId/calibration')
  updateCalibration(@Param('printerId') printerId: string, @Body() body: unknown) {
    return this.bedVision.updateCalibration(printerId, body);
  }

  @Post('vision/:printerId/baseline')
  @RateLimit(15, 60_000)
  captureBaseline(@Param('printerId') printerId: string, @Body() body: unknown) {
    return this.bedVision.captureOrUploadBaseline(printerId, body);
  }

  @Post('vision/:printerId/scan')
  @RateLimit(20, 60_000)
  scanBed(@Param('printerId') printerId: string, @Body() body: unknown) {
    return this.bedVision.scanBed(printerId, body);
  }

  @Post('vision/:printerId/resweep')
  @RateLimit(10, 60_000)
  executeResweep(@Param('printerId') printerId: string, @Body() body: unknown) {
    return this.bedVision.executeTargetedResweep(printerId, body);
  }

  @Get('vision/:printerId/image/:kind')
  async getVisionImage(
    @Param('printerId') printerId: string,
    @Param('kind') kind: string,
    @Res() res: Response,
  ) {
    const safeKind = kind === 'baseline' ? 'baseline' : 'latest';
    const buf = await this.bedVision.readVisionImage(printerId, safeKind);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  }
}
