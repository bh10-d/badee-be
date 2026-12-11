import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import * as fs from 'fs';
import { CurrentUser, Public, Roles } from '../auth/auth.decorators';
import { type AuthTokenPayload, verifyToken } from '../auth/token.util';
import { getEnv } from '../config/env';
import { DatasetService } from './dataset.service';

interface UploadedMulterFile {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
}

@Controller('api/dataset')
@Roles('admin', 'operator')
export class DatasetController {
  constructor(private readonly dataset: DatasetService) {}

  private assertMediaAuth(req: Request, queryToken?: string): void {
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const rawToken = bearer || (queryToken ?? '').trim();
    const user = rawToken ? verifyToken(rawToken, getEnv().JWT_SECRET) : null;
    if (!user || (user.role !== 'admin' && user.role !== 'operator')) {
      throw new UnauthorizedException('Invalid or missing media token');
    }
  }

  private streamLocalFileWithRange(
    filePath: string,
    mimeType: string,
    filename: string,
    req: Request,
    res: Response,
  ) {
    if (!fs.existsSync(filePath)) {
      res.status(404).end('Media file missing on disk');
      return;
    }
    const stat = fs.statSync(filePath);
    const total = stat.size;
    const range = req.headers.range;

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(filename)}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');

    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m?.[1] ? Number.parseInt(m[1], 10) : 0;
      const end = m?.[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Length', String(total));
    fs.createReadStream(filePath).pipe(res);
  }

  @Get('stats')
  getStats() {
    return this.dataset.getStats();
  }

  @Get('tags')
  listTags() {
    return this.dataset.listTags();
  }

  @Get('samples')
  listSamples(
    @Query('status') status?: string,
    @Query('outcome') outcome?: string,
    @Query('brand') brand?: string,
    @Query('model') model?: string,
    @Query('material') material?: string,
    @Query('defectTag') defectTag?: string,
    @Query('hasMedia') hasMedia?: string,
    @Query('needsAiReview') needsAiReview?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.dataset.listSamples({
      status,
      outcome,
      brand,
      model,
      material,
      defectTag,
      hasMedia: hasMedia === 'true' || hasMedia === '1',
      needsAiReview: needsAiReview === 'true' || needsAiReview === '1',
      search,
      limit: limit ? Number(limit) : undefined,
      page: page ? Number(page) : undefined,
      cursor,
    });
  }

  @Post('samples')
  createManualSample(@Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.dataset.createManualSample(body, user.name);
  }

  @Get('samples/:id')
  getSampleDetail(@Param('id') id: string) {
    return this.dataset.getSampleDetail(id);
  }

  @Get('samples/:id/gcode')
  async downloadSampleGcode(@Param('id') id: string, @Res() res: Response) {
    const { filename, text } = await this.dataset.readSampleGcode(id);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(text);
  }

  @Post('samples/:id/review')
  reviewSample(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.dataset.reviewSample(id, body, user.name);
  }

  @Post('samples/:id/discard')
  discardSample(@Param('id') id: string) {
    return this.dataset.discardSample(id);
  }

  @Delete('samples/:id')
  deleteSample(@Param('id') id: string) {
    return this.dataset.deleteSamplePermanently(id);
  }

  @Post('samples/:id/media')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 300 * 1024 * 1024 },
    }),
  )
  uploadSampleMedia(
    @Param('id') id: string,
    @UploadedFile() file: UploadedMulterFile | undefined,
    @Body() body: unknown,
  ) {
    if (!file) throw new BadRequestException('Missing multipart file field "file"');
    return this.dataset.uploadSampleMedia(id, file, body);
  }

  @Public()
  @Get('media/:mediaId')
  async streamSampleMedia(
    @Param('mediaId') mediaId: string,
    @Query('token') queryToken: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    this.assertMediaAuth(req, queryToken);
    const { filePath, mimeType, filename } = await this.dataset.resolveMediaFile(mediaId);
    this.streamLocalFileWithRange(filePath, mimeType, filename, req, res);
  }

  @Delete('media/:mediaId')
  deleteSampleMedia(@Param('mediaId') mediaId: string) {
    return this.dataset.deleteSampleMedia(mediaId);
  }

  @Post('samples/:id/annotations')
  addAnnotation(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.dataset.addAnnotation(id, body, user.name);
  }

  @Patch('annotations/:annotationId/verify')
  verifyAiAnnotation(@Param('annotationId') annotationId: string, @Body() body: unknown) {
    return this.dataset.verifyAiAnnotation(annotationId, body);
  }

  // ==================== KNOWLEDGE BASE ====================

  @Get('knowledge/schema')
  getKnowledgeSchema() {
    return this.dataset.getKnowledgeSchema();
  }

  @Post('knowledge/import')
  importKnowledge(@Body() body: unknown) {
    return this.dataset.importKnowledge(body, { maxItems: 50 });
  }

  @Get('knowledge')
  listKnowledge(
    @Query('scope') scope?: string,
    @Query('entryType') entryType?: string,
    @Query('brand') brand?: string,
    @Query('model') model?: string,
    @Query('material') material?: string,
    @Query('defectTag') defectTag?: string,
    @Query('trustLevel') trustLevel?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
    @Query('summaryOnly') summaryOnly?: string,
  ) {
    return this.dataset.listKnowledge({
      scope,
      entryType,
      brand,
      model,
      material,
      defectTag,
      trustLevel,
      search,
      limit: limit ? Number(limit) : undefined,
      page: page ? Number(page) : undefined,
      summaryOnly: summaryOnly === 'true' || summaryOnly === '1',
    });
  }

  @Get('knowledge/:id')
  getKnowledgeDetail(@Param('id') id: string) {
    return this.dataset.getKnowledgeDetail(id);
  }

  @Post('knowledge')
  createKnowledge(@Body() body: unknown) {
    return this.dataset.createKnowledge(body);
  }

  @Patch('knowledge/:id/trust')
  updateKnowledgeTrust(@Param('id') id: string, @Body() body: unknown) {
    return this.dataset.updateKnowledgeTrust(id, body);
  }

  @Patch('knowledge/:id')
  updateKnowledge(@Param('id') id: string, @Body() body: unknown) {
    return this.dataset.updateKnowledge(id, body);
  }

  @Post('knowledge/:id/media')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 300 * 1024 * 1024 },
    }),
  )
  uploadKnowledgeMedia(@Param('id') id: string, @UploadedFile() file: UploadedMulterFile | undefined) {
    if (!file) throw new BadRequestException('Missing multipart file field "file"');
    return this.dataset.attachKnowledgeMedia(id, file);
  }

  @Public()
  @Get('knowledge/:id/media')
  async streamKnowledgeMedia(
    @Param('id') id: string,
    @Query('token') queryToken: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    this.assertMediaAuth(req, queryToken);
    const { filePath, mimeType, filename } = await this.dataset.resolveKnowledgeMediaFile(id);
    this.streamLocalFileWithRange(filePath, mimeType, filename, req, res);
  }

  @Delete('knowledge/:id')
  deleteKnowledge(@Param('id') id: string) {
    return this.dataset.deleteKnowledge(id);
  }
}
