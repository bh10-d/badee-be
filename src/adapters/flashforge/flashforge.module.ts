import { Module } from '@nestjs/common';
import { FlashForgeAdapter } from './flashforge.adapter';

@Module({
  providers: [FlashForgeAdapter],
  exports: [FlashForgeAdapter],
})
export class FlashForgeModule {}
