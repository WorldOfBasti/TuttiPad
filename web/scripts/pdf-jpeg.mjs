// PDF.js decodes ICC-based JPEGs in JavaScript, even on browsers with a
// native decoder. Give the decoder the PDF's RGB profile, not the camera's.
// Only touch the generated worker. Keep the upstream path for every other case.
function tuttiJpegBlob(bytes, profile) {
  const parts = [bytes.subarray(0, 2)];
  if (profile) {
    // One JPEG APP2 segment, with the two length bytes included in its size.
    const length = profile.length + 16;
    parts.push(new Uint8Array([0xff, 0xe2, length >> 8, length & 255]),
      'ICC_PROFILE\0\x01\x01', profile);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let start = 2;
  for (let pos = 2, segments = 0; pos < bytes.length && segments < 512; segments++) {
    const marker = view.getUint16(pos);
    if (marker === 0xffda) {
      parts.push(bytes.subarray(start));
      return new Blob(parts, { type: 'image/jpeg' });
    }
    if (marker < 0xffc0 || marker === 0xffff) return null;
    const length = view.getUint16(pos + 2);
    if (length < 2 || pos + 2 + length > bytes.length) return null;
    // Page rotation comes from the PDF. Drop EXIF and embedded ICC metadata.
    if (marker === 0xffe1 || marker === 0xffe2) {
      parts.push(bytes.subarray(start, pos));
      start = pos + 2 + length;
    }
    pos += 2 + length;
  }
  return null;
}

async function tuttiDecodeScan(image, space, width, height) {
  if (!space.tuttiProfile && space.name !== 'DeviceRGB' && space.name !== 'DeviceGray') return null;
  try {
    const data = image.canAsyncDecodeImageFromBuffer ? await image.stream.asyncGetBytes() : image.bytes;
    const frame = JpegImage.canUseImageDecoder(data, image.jpegOptions.colorTransform);
    if (frame?.width !== width || frame.height !== height) return null;
    const blob = tuttiJpegBlob(data, space.tuttiProfile);
    if (!blob) return null;
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width === width && bitmap.height === height) return bitmap;
    bitmap.close();
  } catch { /* Let PDF.js handle unsupported or incomplete images. */ }
  return null;
}

export function withNativeJPEG(worker) {
  const profile = 'this.#transformer = qcms_transformer_from_memory(iccProfile, inType, Intent.Perceptual);';
  const insert = 'if (!forceRGBA && !this.smask && !this.mask) {\n      let kind;';
  if (worker.split(profile).length !== 2 || worker.split(insert).length !== 2) {
    throw new Error('Review the native JPEG integration for this PDF.js version.');
  }
  return worker.replace(profile, `${profile}
    if (numComps === 3 && iccProfile.length <= 65519) this.tuttiProfile = iccProfile.slice();`)
    .replace(insert, `${insert}
      // TuttiPad addition for full-size scans. PDF.js still controls page composition.
      if (isOffscreenCanvasSupported && !mustBeResized && bpc === 8 && !this.needsDecode &&
          this.image instanceof JpegStream && drawWidth === originalWidth && drawHeight === originalHeight &&
          drawWidth * drawHeight >= 65536 && drawWidth * drawHeight <= 16000000 &&
          typeof createImageBitmap === "function") {
        const bitmap = await tuttiDecodeScan(this.image, this.colorSpace, drawWidth, drawHeight);
        if (bitmap) return { ...imgData, bitmap };
      }`) + `\n// TuttiPad native scan decoder\n${tuttiJpegBlob}\n${tuttiDecodeScan}\n`;
}
