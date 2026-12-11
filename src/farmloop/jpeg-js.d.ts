declare module 'jpeg-js' {
  export interface JpegRawImageData {
    width: number;
    height: number;
    data: Uint8Array;
  }

  export function decode(
    jpegData: Uint8Array | Buffer,
    opts?: {
      useTArray?: boolean;
      colorTransform?: boolean;
      formatAsRGBA?: boolean;
      tolerantDecoding?: boolean;
      maxResolutionInMP?: number;
      maxMemoryUsageInMB?: number;
    },
  ): JpegRawImageData;

  export function encode(
    imgData: {
      width: number;
      height: number;
      data: Uint8Array | Buffer;
    },
    quality?: number,
  ): {
    width: number;
    height: number;
    data: Buffer;
  };
}
