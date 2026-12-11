import { Module } from '@nestjs/common';
import { AdaptersModule } from '../adapters/adapters.module';
import { DatasetModule } from '../dataset/dataset.module';
import { PrintConfigModule } from '../print-config/print-config.module';
import { AgentKeysService } from './agent-keys.service';
import { AgentToolsController } from './agent-tools.controller';
import { AgentToolsService } from './agent-tools.service';

@Module({
  imports: [AdaptersModule, PrintConfigModule, DatasetModule],
  controllers: [AgentToolsController],
  providers: [AgentKeysService, AgentToolsService],
  exports: [AgentKeysService, AgentToolsService],
})
export class AgentToolsModule {}
