import { Module } from '@nestjs/common';
import { SpoolsController } from './spools.controller';
import { SpoolsService } from './spools.service';

@Module({
  controllers: [SpoolsController],
  providers: [SpoolsService],
  exports: [SpoolsService],
})
export class SpoolsModule {}
