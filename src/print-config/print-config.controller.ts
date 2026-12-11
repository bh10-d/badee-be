import { Body, Controller, Delete, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser, Roles } from '../auth/auth.decorators';
import type { AuthTokenPayload } from '../auth/token.util';
import { PrintConfigService } from './print-config.service';

@Controller('api/print-config')
export class PrintConfigController {
  constructor(private readonly printConfig: PrintConfigService) {}

  @Get('schema')
  getSchema(@Req() req: Request, @Res() res: Response) {
    const { parsed, etag } = this.printConfig.getSchemaBundle();
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.json(parsed);
  }

  @Get('presets')
  getPresets(@Query('brand') brand?: string, @Query('model') model?: string) {
    return this.printConfig.getPresetsBundle(brand, model);
  }

  @Get('custom-presets')
  listCustomPresets(@Query('scope') scope?: string, @Query('brand') brand?: string) {
    return this.printConfig.listCustomProfiles(scope, brand);
  }

  @Roles('admin', 'operator')
  @Post('custom-presets')
  upsertCustomPreset(@Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.printConfig.upsertCustomProfile(body, user.sub);
  }

  @Roles('admin', 'operator')
  @Post('custom-presets/bulk')
  bulkUpsertCustomPresets(@Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.printConfig.bulkUpsertCustomProfiles(body, user.sub);
  }

  @Roles('admin', 'operator')
  @Delete('custom-presets/:id')
  deleteCustomPreset(@Param('id') id: string) {
    return this.printConfig.deleteCustomProfile(id);
  }

  @Roles('admin', 'operator')
  @Post('analyze-stl')
  analyzeStl(@Body() body: unknown) {
    return this.printConfig.analyzeStlGeometry(body);
  }

  @Roles('admin', 'operator')
  @Post('analyze-gcode')
  analyzeGcode(@Body() body: unknown) {
    return this.printConfig.analyzeGcode(body);
  }

  @Roles('admin', 'operator')
  @Post('validate-patches')
  validatePatches(@Body() body: unknown) {
    return this.printConfig.validatePatches(body);
  }
}
