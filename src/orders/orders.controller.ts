import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser, Public, Roles } from '../auth/auth.decorators';
import type { AuthTokenPayload } from '../auth/token.util';
import { RateLimit } from '../common/rate-limit.guard';
import { OrdersService } from './orders.service';

@Controller()
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Public()
  @Get('api/public/farm-summary')
  getPublicFarmSummary() {
    return this.orders.getPublicFarmSummary();
  }

  @Public()
  @Get('api/public/materials')
  listPublicMaterials() {
    return this.orders.listPublicMaterials();
  }

  @Public()
  @Get('api/public/presets')
  listPublicPresets() {
    return this.orders.listPublicPresets();
  }

  @Public()
  @RateLimit(12, 300_000)
  @Post('api/public/analyze-stl')
  analyzePublicStl(@Body() body: unknown) {
    return this.orders.analyzeStlUpload(body);
  }

  @Public()
  @RateLimit(15, 300_000)
  @Post('api/public/quotes')
  createQuoteOrder(@Body() body: unknown) {
    return this.orders.createQuoteOrder(body);
  }

  @Roles('admin', 'operator')
  @Post('api/orders/analyze-stl')
  analyzeStl(@Body() body: unknown) {
    return this.orders.analyzeStlUpload(body);
  }

  @Roles('admin', 'operator')
  @Post('api/orders/:id/dfm-approve')
  approveDfmReview(@Param('id') id: string) {
    return this.orders.approveDfmReview(id);
  }

  @Roles('admin', 'operator')
  @Get('api/orders')
  listOrders() {
    return this.orders.listOrders();
  }

  @Roles('admin', 'operator')
  @Get('api/orders/analytics')
  getFarmAnalytics() {
    return this.orders.getFarmAnalytics();
  }

  @Roles('admin', 'operator')
  @Get('api/orders/batch-plan')
  getBatchPlan(@Query('plateX') plateX?: string, @Query('plateY') plateY?: string) {
    return this.orders.getBatchPlan(plateX ? Number(plateX) : undefined, plateY ? Number(plateY) : undefined);
  }

  @Roles('admin', 'operator')
  @Post('api/orders/batch-slice')
  sliceBatchOrders(@Body() body: unknown, @CurrentUser() user: AuthTokenPayload) {
    return this.orders.sliceBatchOrders(body, user);
  }

  @Roles('admin', 'operator')
  @Post('api/orders/batch-approve')
  approveBatch(@Body() body: unknown) {
    return this.orders.approveBatch(body);
  }

  @Roles('admin', 'operator')
  @Post('api/orders/:id/approve')
  approveOrder(@Param('id') id: string) {
    return this.orders.approveAndEnqueue(id);
  }

  @Roles('admin', 'operator')
  @Patch('api/orders/:id/status')
  updateOrderStatus(@Param('id') id: string, @Body() body: unknown) {
    return this.orders.updateOrderStatus(id, body);
  }

  @Roles('admin', 'operator')
  @Delete('api/orders/:id')
  cancelOrder(@Param('id') id: string) {
    return this.orders.cancelOrder(id);
  }
}
