import { Controller, Get, Module } from '@nestjs/common';
import { AdaptersModule } from './adapters/adapters.module';
import { PrinterRegistryService } from './adapters/core/printer-registry.service';
import { AgentToolsModule } from './agent-tools/agent-tools.module';
import { Public } from './auth/auth.decorators';
import { AuthModule } from './auth/auth.module';
import { CalibrationsModule } from './calibrations/calibrations.module';
import { DatabaseModule } from './database/database.module';
import { DatasetModule } from './dataset/dataset.module';
import { FarmLoopModule } from './farmloop/farmloop.module';
import { MediaModule } from './media/media.module';
import { OrdersModule } from './orders/orders.module';
import { PrintConfigModule } from './print-config/print-config.module';
import { PrintersModule } from './printers/printers.module';
import { QueueModule } from './queue/queue.module';
import { RentalsModule } from './rentals/rentals.module';
import { SlicerModule } from './slicer/slicer.module';
import { SlicingIntelligenceModule } from './slicing-intelligence/slicing-intelligence.module';
import { SpoolsModule } from './spools/spools.module';
import { WsModule } from './ws/ws.module';

@Controller('api/health')
class HealthController {
  constructor(private readonly registry: PrinterRegistryService) {}

  @Public()
  @Get()
  getHealth() {
    const states = Array.from(this.registry.getAllStates().values());
    return {
      status: 'ok',
      uptimeSec: Math.round(process.uptime()),
      printersTotal: states.length,
      printersConnected: states.filter((s) => s.connectionState === 'connected').length,
    };
  }
}

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    AdaptersModule,
    MediaModule,
    RentalsModule,
    PrintersModule,
    SpoolsModule,
    QueueModule,
    OrdersModule,
    SlicerModule,
    CalibrationsModule,
    PrintConfigModule,
    DatasetModule,
    AgentToolsModule,
    FarmLoopModule,
    SlicingIntelligenceModule,
    WsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
