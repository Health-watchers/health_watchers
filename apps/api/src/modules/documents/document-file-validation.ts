import path from 'path';

export type DocumentFormat = 'pdf' | 'jpeg' | 'png' | 'dicom';

export interface DocumentValidationSuccess {
  valid: true;
  format: DocumentFormat;
  extension: string;
  canonicalMimeType: string;
}

export interface DocumentValidationFailure {
  valid: false;
  code: 'INVALID_FILE_TYPE' | 'INVALID_FILE_CONTENT' | 'FILE_TOO_LARGE';
  reason: string;
}

export type DocumentValidationResult = DocumentValidationSuccess | DocumentValidationFailure;

const ALLOWED_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.dcm']);

const EXTENSION_TO_FORMAT: Record<string, DocumentFormat> = {
  '.pdf': 'pdf',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.dcm': 'dicom',
};

const ALLOWED_MIMES_BY_FORMAT: Record<DocumentFormat, ReadonlySet<string>> = {
  pdf: new Set(['application/pdf']),
  jpeg: new Set(['image/jpeg']),
  png: new Set(['image/png']),
  dicom: new Set(['application/dicom', 'application/octet-stream']),
};

const CANONICAL_MIME_BY_FORMAT: Record<DocumentFormat, string> = {
  pdf: 'application/pdf',
  jpeg: 'image/jpeg',
  png: 'image/png',
  dicom: 'application/dicom',
};

const DANGEROUS_EMBEDDED_EXTENSION_RE =
  /\.(exe|dll|bat|cmd|sh|ps1|msi|com|scr|vbs|js|mjs|cjs|php|phtml|jsp|asp|aspx|html|htm|xhtml|svg|jar)\./i;

const ACTIVE_WEB_PAYLOAD_RE =
  /<script[\s>/]|<\/script>|<!doctype\s+html|<html[\s>]|<svg[\s>]|<iframe[\s>]|<\?php|javascript:/i;

const ACTIVE_PDF_ACTION_RE =
  /\/JavaScript(?![A-Za-z0-9_])|\/JS(?![A-Za-z0-9_])|\/Launch(?![A-Za-z0-9_])/;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function normalizeMimeType(mimeType: string): string {
  return (mimeType.split(';')[0] ?? '').trim().toLowerCase();
}

function hasControlOrTraversalChars(fileName: string): boolean {
  if (fileName.includes('\0') || /[\x00-\x1f\x7f]/.test(fileName)) {
    return true;
  }
  return fileName.includes('..') || fileName.includes('/') || fileName.includes('\\');
}

export function validateDocumentFilename(fileName: string): DocumentValidationFailure | null {
  if (!fileName || fileName.trim().length === 0) {
    return { valid: false, code: 'INVALID_FILE_TYPE', reason: 'File name is required.' };
  }
  if (hasControlOrTraversalChars(fileName)) {
    return {
      valid: false,
      code: 'INVALID_FILE_TYPE',
      reason: 'File name contains invalid path or control characters.',
    };
  }
  const baseName = path.basename(fileName);
  const ext = path.extname(baseName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      code: 'INVALID_FILE_TYPE',
      reason: 'Only PDF, JPEG, PNG, and DICOM files are allowed.',
    };
  }
  if (DANGEROUS_EMBEDDED_EXTENSION_RE.test(baseName)) {
    return {
      valid: false,
      code: 'INVALID_FILE_TYPE',
      reason: 'File name contains a disallowed embedded extension.',
    };
  }
  return null;
}

export function validateDocumentMimeAndExtension(
  mimeType: string,
  fileName: string
): { valid: true; format: DocumentFormat; extension: string } | DocumentValidationFailure {
  const filenameErr = validateDocumentFilename(fileName);
  if (filenameErr) return filenameErr;

  const ext = path.extname(fileName).toLowerCase();
  const format = EXTENSION_TO_FORMAT[ext];
  if (!format) {
    return {
      valid: false,
      code: 'INVALID_FILE_TYPE',
      reason: 'Only PDF, JPEG, PNG, and DICOM files are allowed.',
    };
  }

  const normalizedMime = normalizeMimeType(mimeType);
  const allowedMimes = ALLOWED_MIMES_BY_FORMAT[format];
  if (!allowedMimes.has(normalizedMime)) {
    return {
      valid: false,
      code: 'INVALID_FILE_TYPE',
      reason: `Declared MIME type "${normalizedMime || 'unknown'}" does not match extension "${ext}".`,
    };
  }

  return { valid: true, format, extension: ext };
}

function isDisallowedMagicHeader(buffer: Buffer): string | null {
  if (buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) {
    return 'PE/DOS executable';
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x7f &&
    buffer[1] === 0x45 &&
    buffer[2] === 0x4c &&
    buffer[3] === 0x46
  ) {
    return 'ELF executable';
  }
  if (buffer.length >= 4) {
    const u32 = buffer.readUInt32BE(0);
    if (
      u32 === 0xfeedface ||
      u32 === 0xfeedfacf ||
      u32 === 0xcefaedfe ||
      u32 === 0xcffaedfe ||
      u32 === 0xcafebabe
    ) {
      return 'Mach-O/Java binary';
    }
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(ZIP_SIGNATURE)) {
    return 'ZIP/archive';
  }
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return 'GZIP archive';
  }
  if (buffer.length >= 2 && buffer[0] === 0x23 && buffer[1] === 0x21) {
    return 'shell script';
  }
  const headText = buffer.subarray(0, Math.min(buffer.length, 512)).toString('latin1').trimStart();
  if (/^(GIF87a|GIF89a)/i.test(headText)) {
    return 'GIF image';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'WebP image';
  }
  if (/^(<!doctype|<html|<script|<svg|<\?xml|<\?php)/i.test(headText)) {
    return 'HTML/XML/script';
  }
  return null;
}

export function detectBufferFormat(buffer: Buffer): DocumentFormat | null {
  if (buffer.length >= 7) {
    const head = buffer.toString('ascii', 0, 7);
    if (/^%PDF-[12]\./.test(head)) {
      return 'pdf';
    }
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return 'png';
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    const fourth = buffer[3];
    if (fourth !== undefined && fourth >= 0xc0) {
      return 'jpeg';
    }
  }
  if (buffer.length >= 132 && buffer.toString('ascii', 128, 132) === 'DICM') {
    return 'dicom';
  }
  return null;
}

function validatePdfBuffer(buffer: Buffer): DocumentValidationFailure | null {
  // Require %PDF-[12]. at byte offset 0 so prefix polyglots (e.g. GIF89a...%PDF-1.4) are rejected.
  if (buffer.length < 12 || !/^%PDF-[12]\.\d/.test(buffer.toString('ascii', 0, 8))) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Invalid PDF header at offset 0.',
    };
  }

  const lastEof = buffer.lastIndexOf('%%EOF');
  if (lastEof < 8) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Malformed PDF: missing %%EOF trailer.',
    };
  }

  const trailing = buffer.subarray(lastEof + 5).toString('latin1');
  if (/[^\r\n\t ]/.test(trailing)) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected PDF payload with trailing data after %%EOF.',
    };
  }

  const latin1 = buffer.toString('latin1');
  if (ACTIVE_WEB_PAYLOAD_RE.test(latin1)) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected polyglot PDF containing embedded HTML or script markers.',
    };
  }

  if (ACTIVE_PDF_ACTION_RE.test(latin1)) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected PDF containing active JavaScript or Launch actions.',
    };
  }

  return null;
}

function validatePngBuffer(buffer: Buffer): DocumentValidationFailure | null {
  if (buffer.length < 45 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Invalid or truncated PNG file.',
    };
  }

  let offset = 8;
  let sawIHDR = false;
  let sawIEND = false;

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const chunkType = buffer.toString('ascii', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(chunkType)) {
      return {
        valid: false,
        code: 'INVALID_FILE_CONTENT',
        reason: 'Malformed PNG chunk header.',
      };
    }

    const nextOffset = offset + 12 + length;
    if (length > 0x7fffffff || nextOffset > buffer.length) {
      return {
        valid: false,
        code: 'INVALID_FILE_CONTENT',
        reason: 'Malformed or truncated PNG chunk length.',
      };
    }

    const chunkData = buffer.subarray(offset + 8, offset + 8 + length);

    if (!sawIHDR) {
      if (chunkType !== 'IHDR' || length !== 13) {
        return {
          valid: false,
          code: 'INVALID_FILE_CONTENT',
          reason: 'Malformed PNG: first chunk must be a 13-byte IHDR.',
        };
      }
      const width = chunkData.readUInt32BE(0);
      const height = chunkData.readUInt32BE(4);
      if (width === 0 || height === 0) {
        return {
          valid: false,
          code: 'INVALID_FILE_CONTENT',
          reason: 'Malformed PNG: zero image dimensions.',
        };
      }
      sawIHDR = true;
    }

    if (chunkType === 'tEXt' || chunkType === 'zTXt' || chunkType === 'iTXt') {
      const text = chunkData.toString('latin1');
      if (ACTIVE_WEB_PAYLOAD_RE.test(text) || chunkData.includes(ZIP_SIGNATURE)) {
        return {
          valid: false,
          code: 'INVALID_FILE_CONTENT',
          reason: 'Rejected PNG containing polyglot payload in metadata chunk.',
        };
      }
    }

    offset = nextOffset;

    if (chunkType === 'IEND') {
      if (length !== 0) {
        return {
          valid: false,
          code: 'INVALID_FILE_CONTENT',
          reason: 'Malformed PNG IEND chunk.',
        };
      }
      sawIEND = true;
      break;
    }
  }

  if (!sawIHDR || !sawIEND || offset !== buffer.length) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected PNG with missing IEND or trailing polyglot bytes.',
    };
  }

  if (ACTIVE_WEB_PAYLOAD_RE.test(buffer.toString('latin1')) || buffer.includes(ZIP_SIGNATURE)) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected PNG containing embedded script or archive signature.',
    };
  }

  return null;
}

function validateJpegBuffer(buffer: Buffer): DocumentValidationFailure | null {
  if (buffer.length < 6 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Invalid or truncated JPEG file.',
    };
  }

  let offset = 2;
  let reachedEoi = false;

  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      return {
        valid: false,
        code: 'INVALID_FILE_CONTENT',
        reason: 'Malformed JPEG marker stream.',
      };
    }

    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset++;
    }
    if (offset >= buffer.length) {
      return {
        valid: false,
        code: 'INVALID_FILE_CONTENT',
        reason: 'Truncated JPEG marker.',
      };
    }

    const marker = buffer[offset]!;
    offset++;

    if (marker === 0xd9) {
      reachedEoi = true;
      break;
    }

    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > buffer.length) {
      return {
        valid: false,
        code: 'INVALID_FILE_CONTENT',
        reason: 'Truncated JPEG segment length.',
      };
    }

    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      return {
        valid: false,
        code: 'INVALID_FILE_CONTENT',
        reason: 'Malformed JPEG segment length.',
      };
    }

    if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef)) {
      const segPayload = buffer.subarray(offset + 2, offset + segmentLength);
      if (
        ACTIVE_WEB_PAYLOAD_RE.test(segPayload.toString('latin1')) ||
        segPayload.includes(ZIP_SIGNATURE)
      ) {
        return {
          valid: false,
          code: 'INVALID_FILE_CONTENT',
          reason: 'Rejected JPEG containing polyglot payload in metadata segment.',
        };
      }
    }

    offset += segmentLength;

    if (marker === 0xda) {
      // Entropy-coded scan data: scan until unstuffed 0xFF 0xD9 (EOI) or next marker.
      while (offset < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset++;
          continue;
        }
        while (offset < buffer.length && buffer[offset] === 0xff) {
          offset++;
        }
        if (offset >= buffer.length) {
          return {
            valid: false,
            code: 'INVALID_FILE_CONTENT',
            reason: 'Truncated JPEG entropy stream.',
          };
        }
        const scanMarker = buffer[offset]!;
        if (scanMarker === 0x00 || (scanMarker >= 0xd0 && scanMarker <= 0xd7)) {
          offset++;
          continue;
        }
        if (scanMarker === 0xd9) {
          offset++;
          reachedEoi = true;
          break;
        }
        // Another JPEG marker (e.g. progressive scan DQT/DHT/SOS) — step back to 0xFF
        offset--;
        break;
      }
      if (reachedEoi) {
        break;
      }
    }
  }

  if (!reachedEoi || offset !== buffer.length) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected JPEG with missing EOI or trailing polyglot bytes.',
    };
  }

  if (ACTIVE_WEB_PAYLOAD_RE.test(buffer.toString('latin1')) || buffer.includes(ZIP_SIGNATURE)) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected JPEG containing embedded script or archive signature.',
    };
  }

  return null;
}

function validateDicomBuffer(buffer: Buffer): DocumentValidationFailure | null {
  if (buffer.length < 132 || buffer.toString('ascii', 128, 132) !== 'DICM') {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Invalid DICOM file: missing DICM signature at offset 128.',
    };
  }

  const preamble = buffer.subarray(0, 128);
  const disallowedInPreamble = isDisallowedMagicHeader(preamble);
  if (disallowedInPreamble) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: `Rejected DICOM polyglot with ${disallowedInPreamble} header in preamble.`,
    };
  }

  const preambleLatin1 = preamble.toString('latin1');
  if (
    ACTIVE_WEB_PAYLOAD_RE.test(preambleLatin1) ||
    preamble.includes(ZIP_SIGNATURE) ||
    preambleLatin1.includes('%PDF-') ||
    preamble.subarray(0, 4).toString('ascii') === 'II*\0' ||
    preamble.subarray(0, 4).toString('ascii') === 'MM\0*' ||
    (preamble.length >= 8 && preamble.subarray(0, 8).equals(PNG_SIGNATURE)) ||
    (preamble[0] === 0xff && preamble[1] === 0xd8 && preamble[2] === 0xff)
  ) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected DICOM polyglot containing embedded payload in 128-byte preamble.',
    };
  }

  if (ACTIVE_WEB_PAYLOAD_RE.test(buffer.toString('latin1'))) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Rejected DICOM containing embedded HTML or script markers.',
    };
  }

  return null;
}

export function validateDocumentUpload(
  file: { originalname: string; mimetype: string; buffer?: Buffer; size?: number },
  maxSizeBytes?: number
): DocumentValidationResult {
  if (maxSizeBytes !== undefined && (file.size ?? file.buffer?.length ?? 0) > maxSizeBytes) {
    return {
      valid: false,
      code: 'FILE_TOO_LARGE',
      reason: `File exceeds the ${Math.round(maxSizeBytes / (1024 * 1024))} MB limit.`,
    };
  }

  const mimeCheck = validateDocumentMimeAndExtension(file.mimetype, file.originalname);
  if (!mimeCheck.valid) {
    return mimeCheck;
  }

  const buffer = file.buffer;
  if (!buffer || buffer.length === 0) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'Uploaded file is empty.',
    };
  }

  const disallowed = isDisallowedMagicHeader(buffer);
  if (disallowed) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: `File content is ${disallowed}, which is not permitted.`,
    };
  }

  const detectedFormat = detectBufferFormat(buffer);
  if (!detectedFormat) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: 'File content does not match a supported PDF, JPEG, PNG, or DICOM signature.',
    };
  }

  if (detectedFormat !== mimeCheck.format) {
    return {
      valid: false,
      code: 'INVALID_FILE_CONTENT',
      reason: `File content (${detectedFormat}) does not match declared file type (${mimeCheck.format}).`,
    };
  }

  let structureErr: DocumentValidationFailure | null = null;
  switch (detectedFormat) {
    case 'pdf':
      structureErr = validatePdfBuffer(buffer);
      break;
    case 'png':
      structureErr = validatePngBuffer(buffer);
      break;
    case 'jpeg':
      structureErr = validateJpegBuffer(buffer);
      break;
    case 'dicom':
      structureErr = validateDicomBuffer(buffer);
      break;
  }

  if (structureErr) {
    return structureErr;
  }

  return {
    valid: true,
    format: detectedFormat,
    extension: mimeCheck.extension,
    canonicalMimeType: CANONICAL_MIME_BY_FORMAT[detectedFormat],
  };
}
