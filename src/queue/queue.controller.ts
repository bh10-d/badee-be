import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Roles } from '../auth/auth.decorators';
import { QueueService } from './queue.service';

@Roles('admin', 'operator')
@Controller('api/queue')
export class QueueController {
  constructor(private readonly queue: QueueService) {}

  @Get()
  list(@Query('printerId') printerId?: string) {
    return this.queue.list(printerId);
  }

  @Get('auto-dispatch')
  getAutoDispatchState() {
    return this.queue.getAutoDispatchState();
  }

  @Patch('auto-dispatch')
  setAutoDispatchState(@Body() body: unknown) {
    return this.queue.setAutoDispatchState(body);
  }

  @Post()
  enqueue(@Body() body: unknown) {
    return this.queue.enqueue(body);
  }

  @Post(':id/dispatch')
  dispatch(@Param('id') id: string, @Body() body: unknown) {
    return this.queue.dispatch(id, body);
  }

  @Patch(':id/priority')
  updatePriority(@Param('id') id: string, @Body() body: unknown) {
    return this.queue.updatePriority(id, body);
  }

  @Patch(':id/assign')
  assignPrinter(@Param('id') id: string, @Body() body: unknown) {
    return this.queue.assignPrinter(id, body);
  }

  @Post(':id/retry')
  retry(@Param('id') id: string) {
    return this.queue.retry(id);
  }

  @Delete(':id')
  cancel(@Param('id') id: string) {
    return this.queue.cancel(id);
  }
}
