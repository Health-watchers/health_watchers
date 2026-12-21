import path from 'path';
import { validateDocumentUpload } from '@api/modules/documents/document-file-validation';

const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
const ALLOWED_EXTENSIONS_BY_MIME: Record<string, ReadonlySet<string>> = {
  'application/pdf': new Set(['.pdf']),
  'image/jpeg': new Set(['.jpg', '.jpeg']),
  'image/png': new Set(['.png']),
};
const MAX_SIZE_BYTES = 10 * 1024 * 1024;

export interface FileValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateUploadedFile(
  mimeType: string,
  sizeBytes: number,
  fileName: string,
  buffer?: Buffer
): FileValidationResult {
  if (!ALLOWED_MIME_TYPES.has(mimeType))
    return {
      valid: false,
      reason: `File type "${mimeType}" is not allowed. Accepted types: PDF, JPEG, PNG.`,
    };

  if (sizeBytes > MAX_SIZE_BYTES) {
    const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(1);
    return { valid: false, reason: `File size ${sizeMB}MB exceeds the 10MB limit.` };
  }

  if (!fileName || fileName.trim().length === 0)
    return { valid: false, reason: 'File name is required.' };

  if (
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0')
  )
    return { valid: false, reason: 'File name contains invalid characters.' };

  const ext = path.extname(fileName).toLowerCase();
  const allowedExts = ALLOWED_EXTENSIONS_BY_MIME[mimeType];
  if (!allowedExts || !allowedExts.has(ext)) {
    return {
      valid: false,
      reason: `File extension "${ext || 'none'}" does not match declared MIME type "${mimeType}".`,
    };
  }

  if (buffer !== undefined) {
    const contentCheck = validateDocumentUpload(
      { originalname: fileName, mimetype: mimeType, buffer, size: sizeBytes },
      MAX_SIZE_BYTES
    );
    if (!contentCheck.valid) {
      return { valid: false, reason: contentCheck.reason };
    }
  }

  return { valid: true };
}

export { ALLOWED_MIME_TYPES, MAX_SIZE_BYTES };
