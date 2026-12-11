import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { PrinterFilesService } from './printer-files.service';
import { PrintersController } from './printers.controller';
import { PrintersService } from './printers.service';

@Module({
  imports: [MediaModule],
  controllers: [PrintersController],
  providers: [PrinterFilesService, PrintersService],
  exports: [PrintersService, PrinterFilesService],
})
export class PrintersModule {}
