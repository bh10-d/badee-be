import { Module } from '@nestjs/common';
import { SlicerModule } from '../slicer/slicer.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { PlateBatcherService } from './plate-batcher.service';
import { SlicerQuoteService } from './slicer-quote.service';
import { StlAnalyzerService } from './stl-analyzer.service';

@Module({
  imports: [SlicerModule],
  controllers: [OrdersController],
  providers: [SlicerQuoteService, PlateBatcherService, StlAnalyzerService, OrdersService],
  exports: [OrdersService, PlateBatcherService, StlAnalyzerService],
})
export class OrdersModule {}
