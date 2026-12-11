import { Module } from '@nestjs/common';
import { BambuAdapter } from './bambu.adapter';

@Module({
  providers: [BambuAdapter],
  exports: [BambuAdapter],
})
export class BambuModule {}
