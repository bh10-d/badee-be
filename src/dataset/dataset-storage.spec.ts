import * as fs from 'fs';
import { describe, expect, it } from 'vitest';
import { normalizeTags } from './dataset.constants';
import { DatasetStorageService } from './dataset-storage.service';

describe('DatasetStorageService & tag normalization', () => {
  it('normalizes both standard and custom free-form tags cleanly without duplicates', () => {
    const out = normalizeTags([' Stringing ', 'stringing', 'Nhựa Ẩm Khó Bám', 'vo  mong', '']);
    expect(out).toEqual(['stringing', 'nhựa_ẩm_khó_bám', 'vo_mong']);
  });

  it('compresses .gcode.gz, stores media, validates MIME, and purges all files on discard', async () => {
    const storage = new DatasetStorageService();
    const testSampleId = `test_sample_${Date.now()}`;
    const gcode = '; test gcode\nG28\nG1 X10 Y10 E0.5\n'.repeat(50);

    try {
      const savedGcode = await storage.saveGcodeGzipped(testSampleId, gcode);
      expect(fs.existsSync(savedGcode.storagePath)).toBe(true);
      expect(savedGcode.storagePath.endsWith('print.gcode.gz')).toBe(true);
      expect(savedGcode.sizeBytes).toBeLessThan(Buffer.byteLength(gcode, 'utf8'));

      const restored = await storage.readGcodeText(savedGcode.storagePath);
      expect(restored).toBe(gcode);

      const photo = await storage.saveSampleMediaBuffer(
        testSampleId,
        'result_top.jpg',
        'image/jpeg',
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]),
      );
      expect(photo.kind).toBe('photo');
      expect(fs.existsSync(photo.storagePath)).toBe(true);

      await expect(
        storage.saveSampleMediaBuffer(testSampleId, 'bad.exe', 'application/octet-stream', Buffer.from('MZ')),
      ).rejects.toThrow(/Unsupported media file/i);

      // Discard must immediately remove BOTH .gcode.gz and photos from disk
      await storage.deleteSampleDirectory(testSampleId);
      expect(fs.existsSync(savedGcode.storagePath)).toBe(false);
      expect(fs.existsSync(photo.storagePath)).toBe(false);
    } finally {
      await storage.deleteSampleDirectory(testSampleId);
    }
  });
});
