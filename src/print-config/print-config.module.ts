import { Module } from '@nestjs/common';
import { DatasetModule } from '../dataset/dataset.module';
import { SlicingIntelligenceModule } from '../slicing-intelligence/slicing-intelligence.module';
import { PrintConfigController } from './print-config.controller';
import { PrintConfigService } from './print-config.service';

@Module({
  imports: [DatasetModule, SlicingIntelligenceModule],
  controllers: [PrintConfigController],
  providers: [PrintConfigService],
  exports: [PrintConfigService],
})
export class PrintConfigModule {}
