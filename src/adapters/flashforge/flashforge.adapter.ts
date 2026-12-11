import { Injectable } from '@nestjs/common';
import type { DriverInitConfig, IBrandAdapter, IPrinterDriver } from '../core/printer-driver.interface';
import { FlashForgeHttpDriver } from './drivers/flashforge-http.driver';
import { FLASHFORGE_SUPPORTED_SLUGS } from './flashforge-catalog';

@Injectable()
export class FlashForgeAdapter implements IBrandAdapter {
  readonly brand = 'flashforge' as const;
  readonly supportedModels = FLASHFORGE_SUPPORTED_SLUGS;

  createDriver(config: DriverInitConfig): IPrinterDriver {
    return new FlashForgeHttpDriver(config);
  }
}
