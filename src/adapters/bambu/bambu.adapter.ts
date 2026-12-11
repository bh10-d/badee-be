import { Injectable } from '@nestjs/common';
import type { DriverInitConfig, IBrandAdapter, IPrinterDriver } from '../core/printer-driver.interface';
import { BAMBU_SUPPORTED_SLUGS } from './bambu-catalog';
import { BambuLanDriver } from './drivers/bambu-lan.driver';

@Injectable()
export class BambuAdapter implements IBrandAdapter {
  readonly brand = 'bambu' as const;
  readonly supportedModels = BAMBU_SUPPORTED_SLUGS;

  createDriver(config: DriverInitConfig): IPrinterDriver {
    return new BambuLanDriver(config);
  }
}
