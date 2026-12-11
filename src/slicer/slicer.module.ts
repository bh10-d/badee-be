import { Module } from '@nestjs/common';
import { PrintersModule } from '../printers/printers.module';
import { QueueModule } from '../queue/queue.module';
import { RentalsModule } from '../rentals/rentals.module';
import { SlicerController } from './slicer.controller';
import { SlicerService } from './slicer.service';
import { SlicerHistoryService } from './slicer-history.service';

@Module({
  imports: [PrintersModule, QueueModule, RentalsModule],
  controllers: [SlicerController],
  providers: [SlicerHistoryService, SlicerService],
  exports: [SlicerService, SlicerHistoryService],
})
export class SlicerModule {}
