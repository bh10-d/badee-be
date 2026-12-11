import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { CalibrationsController } from './calibrations.controller';
import { CalibrationsService } from './calibrations.service';

@Module({
  imports: [DatabaseModule],
  controllers: [CalibrationsController],
  providers: [CalibrationsService],
  exports: [CalibrationsService],
})
export class CalibrationsModule {}
