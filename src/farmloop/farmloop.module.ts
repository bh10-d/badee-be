import { forwardRef, Module } from '@nestjs/common';
import { DatasetModule } from '../dataset/dataset.module';
import { PrintersModule } from '../printers/printers.module';
import { QueueModule } from '../queue/queue.module';
import { RentalsModule } from '../rentals/rentals.module';
import { BedVisionService } from './bed-vision.service';
import { FarmLoopController } from './farmloop.controller';
import { FarmLoopPresetsService } from './farmloop-presets.service';
import { FarmLoopProcessorService } from './farmloop-processor.service';

@Module({
  imports: [DatasetModule, RentalsModule, PrintersModule, forwardRef(() => QueueModule)],
  controllers: [FarmLoopController],
  providers: [FarmLoopPresetsService, BedVisionService, FarmLoopProcessorService],
  exports: [FarmLoopPresetsService, BedVisionService, FarmLoopProcessorService],
})
export class FarmLoopModule {}
