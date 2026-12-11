import { forwardRef, Module } from '@nestjs/common';
import { FarmLoopModule } from '../farmloop/farmloop.module';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import { SpoolsModule } from '../spools/spools.module';
import { QueueController } from './queue.controller';
import { QueueService } from './queue.service';

@Module({
  imports: [SpoolsModule, forwardRef(() => FarmLoopModule)],
  controllers: [QueueController],
  providers: [QueueService, GcodeValidatorService],
  exports: [QueueService],
})
export class QueueModule {}
