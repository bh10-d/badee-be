import { Global, Module } from '@nestjs/common';
import { AnycubicModule } from './anycubic/anycubic.module';
import { BambuModule } from './bambu/bambu.module';
import { PrinterRegistryService } from './core/printer-registry.service';
import { LanDiscoveryService } from './discovery/lan-discovery.service';
import { ElegooModule } from './elegoo/elegoo.module';
import { FlashForgeModule } from './flashforge/flashforge.module';

@Global()
@Module({
  imports: [ElegooModule, AnycubicModule, BambuModule, FlashForgeModule],
  providers: [PrinterRegistryService, LanDiscoveryService],
  exports: [PrinterRegistryService, LanDiscoveryService],
})
export class AdaptersModule {}
