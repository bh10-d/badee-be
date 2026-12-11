/**
 * Bambu Lab HMS (Health Management System) & print_error decoder.
 * Converts firmware `(attr, code)` hex pairs (e.g. attr=0x07002000, code=0x00020004)
 * into canonical `0700-2000-0002-0004` HMS codes, human-readable bilingual diagnostics,
 * severity levels, and official Bambu Wiki troubleshooting links.
 */

export interface DecodedHmsAlert {
  code: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  wikiUrl: string;
}

function toHex4(n: number): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function formatHmsCode(attr: number, code: number): string {
  const a = toHex4(attr);
  const c = toHex4(code);
  return `${a.slice(0, 4)}-${a.slice(4, 8)}-${c.slice(0, 4)}-${c.slice(4, 8)}`;
}

/** Exact HMS code lookup (common Bambu A1 / A1 mini / P1 / X1 / H2 codes from BambuStudio). */
const EXACT_HMS_MESSAGES: Record<string, { severity: 'warn' | 'error'; msg: string }> = {
  '0700-2000-0002-0001': {
    severity: 'error',
    msg: 'AMS / AMS Lite hết nhựa ở khay đang in (Filament runout)',
  },
  '0700-2000-0002-0002': {
    severity: 'error',
    msg: 'AMS không thể đẩy nhựa vào đầu đùn (Failed to feed filament)',
  },
  '0700-2000-0002-0003': {
    severity: 'error',
    msg: 'AMS không thể rút nhựa về cuộn (Failed to pull back filament)',
  },
  '0700-2000-0002-0004': {
    severity: 'error',
    msg: 'Nhựa bị rối hoặc kẹt cuộn trên AMS / AMS Lite (Filament tangled/stuck)',
  },
  '0700-4000-0002-0001': {
    severity: 'warn',
    msg: 'Phát hiện nhựa trong đầu đùn khi khởi động (Filament detected in toolhead)',
  },
  '0700-5000-0002-0001': {
    severity: 'error',
    msg: 'Mất kết nối giao tiếp với hộp AMS / AMS Lite (AMS communication lost)',
  },
  '0700-8000-0001-0001': {
    severity: 'warn',
    msg: 'Dao cắt nhựa bị kẹt — kiểm tra cần gạt dao cắt (Filament cutter stuck)',
  },
  '0300-0100-0001-0001': {
    severity: 'error',
    msg: 'Lỗi cảm biến nhiệt bàn in / bàn in không gia nhiệt được (Heatbed temp abnormal)',
  },
  '0300-0200-0001-0001': {
    severity: 'error',
    msg: 'Lỗi gia nhiệt đầu phun / cảm biến nhiệt đầu phun (Hotend temp abnormal)',
  },
  '0300-0D00-0001-0003': {
    severity: 'error',
    msg: 'Lỗi cảm biến cân bàn tự động (Auto bed leveling sensor abnormal)',
  },
  '0300-4000-0002-0001': {
    severity: 'warn',
    msg: 'Phát hiện mất bước trục X/Y — đã tự động phục hồi (Step loss detected)',
  },
  '0300-0A00-0001-0001': {
    severity: 'error',
    msg: 'Quạt tản nhiệt đầu phun (Hotend Fan) dừng quay hoặc kẹt',
  },
  '0300-0B00-0001-0001': {
    severity: 'warn',
    msg: 'Quạt làm mát mẫu in (Part Cooling Fan) tốc độ bất thường',
  },
  '0500-0300-0001-0002': { severity: 'error', msg: 'Không đọc được thẻ nhớ MicroSD hoặc thẻ SD đầy / lỗi' },
  '0C00-0300-0002-0001': {
    severity: 'warn',
    msg: 'Phát hiện nhựa cuốn quanh đầu phun (Nozzle clumping / wrap detected)',
  },
  '0C00-0300-0003-0001': {
    severity: 'warn',
    msg: 'Cảnh báo lỗi tơ nhện / bong mẫu (Spaghetti detection alert)',
  },
};

/** Module-level fallback descriptions based on the first 4 hex digits of HMS `attr`. */
const HMS_MODULE_PREFIX: Record<string, string> = {
  '0300': 'Hệ thống chuyển động / gia nhiệt (Motion & Thermal)',
  '0500': 'Hệ thống bo mạch chủ / Thẻ nhớ SD (Mainboard & Storage)',
  '0700': 'Hệ thống AMS / AMS Lite & Nạp nhựa (AMS & Filament)',
  '0C00': 'Hệ thống Camera / Kiểm tra đầu in (Vision & Monitoring)',
  '1200': 'Hệ thống AMS phụ / Sấy nhựa (AMS Unit / Dryer)',
};

export function decodeBambuHmsList(
  rawHms?: Array<{ attr?: number; code?: number }>,
  printError?: number,
): DecodedHmsAlert[] {
  const alerts: DecodedHmsAlert[] = [];
  const seen = new Set<string>();

  if (Array.isArray(rawHms)) {
    for (const item of rawHms) {
      if (typeof item?.attr !== 'number' || typeof item?.code !== 'number') continue;
      if (item.attr === 0 && item.code === 0) continue;
      const formatted = formatHmsCode(item.attr, item.code);
      if (seen.has(formatted)) continue;
      seen.add(formatted);

      const exact = EXACT_HMS_MESSAGES[formatted];
      const prefix = formatted.slice(0, 4);
      const sevBits = (item.code >>> 16) & 0xffff;
      const severity: DecodedHmsAlert['severity'] =
        exact?.severity ?? (sevBits <= 2 ? 'error' : sevBits === 3 ? 'warn' : 'info');
      const moduleLabel = HMS_MODULE_PREFIX[prefix] ?? 'Cảnh báo thiết bị Bambu';
      const message = exact?.msg ?? `${moduleLabel} (HMS ${formatted})`;
      const wikiSlug = formatted.replace(/-/g, '_');

      alerts.push({
        code: formatted,
        severity,
        message,
        wikiUrl: `https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/${wikiSlug}`,
      });
    }
  }

  if (typeof printError === 'number' && printError !== 0) {
    const hexErr = `0x${(printError >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
    if (!seen.has(hexErr)) {
      alerts.push({
        code: hexErr,
        severity: 'error',
        message: `Máy báo lỗi lệnh in (${hexErr}) — kiểm tra màn hình máy in hoặc thẻ SD`,
        wikiUrl: 'https://wiki.bambulab.com/en/hms/home',
      });
    }
  }

  return alerts;
}
