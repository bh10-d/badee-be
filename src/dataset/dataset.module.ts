import { Module } from '@nestjs/common';
import { AdaptersModule } from '../adapters/adapters.module';
import { SlicingIntelligenceModule } from '../slicing-intelligence/slicing-intelligence.module';
import { CameraSnapshotService } from './camera-snapshot.service';
import { DatasetController } from './dataset.controller';
import { DatasetService } from './dataset.service';
import { DatasetCaptureService } from './dataset-capture.service';
import { DatasetStorageService } from './dataset-storage.service';

@Module({
  imports: [AdaptersModule, SlicingIntelligenceModule],
  controllers: [DatasetController],
  providers: [DatasetStorageService, CameraSnapshotService, DatasetCaptureService, DatasetService],
  exports: [DatasetStorageService, CameraSnapshotService, DatasetService],
})
export class DatasetModule {}
