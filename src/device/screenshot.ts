import sharp from "sharp";

// Downscale and JPEG-encode a WebDriver screenshot so it fits a chat tool result.
export async function encodeScreenshot(
  base64Png: string,
  maxSide: number
): Promise<{ data: string; width: number; height: number; srcWidth: number }> {
  const img = sharp(Buffer.from(base64Png, "base64"));
  const meta = await img.metadata();
  const srcWidth = meta.width ?? 0;
  const srcHeight = meta.height ?? 0;
  const scale = Math.min(1, maxSide / Math.max(srcWidth || 1, srcHeight || 1));
  const width = Math.max(1, Math.round(srcWidth * scale));
  const height = Math.max(1, Math.round(srcHeight * scale));
  const buf = await img.resize(width, height).jpeg({ quality: 70 }).toBuffer();
  return { data: buf.toString("base64"), width, height, srcWidth };
}
