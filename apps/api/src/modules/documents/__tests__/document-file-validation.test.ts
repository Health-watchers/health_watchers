/**
 * Document upload validation tests — MIME mismatch, magic bytes, and polyglot payloads
 */
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';

jest.mock('@health-watchers/config', () => ({
  config: {
    storage: { driver: 'local', localUploadDir: '/tmp/hw-test-uploads' },
  },
}));

jest.mock('@api/middlewares/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = {
      userId: new Types.ObjectId().toString(),
      clinicId: '507f1f77bcf86cd799439011',
      role: 'DOCTOR',
    };
    next();
  },
}));

jest.mock('../models/document.model', () => ({
  DocumentModel: {
    create: jest.fn().mockResolvedValue({ _id: '507f1f77bcf86cd799439099' }),
    findOne: jest.fn(),
    findById: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    find: jest.fn(),
    countDocuments: jest.fn(),
  },
}));

jest.mock('../models/document-version.model', () => ({
  DocumentVersionModel: {
    create: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
  },
}));

jest.mock('../storage.service', () => ({
  uploadFile: jest.fn().mockResolvedValue(undefined),
  getDownloadUrl: jest.fn(),
  downloadFile: jest.fn(),
}));

jest.mock('../document-encryption.service', () => ({
  encryptBuffer: jest.fn(),
  decryptBuffer: jest.fn(),
  sha256: jest.fn().mockReturnValue('abc123'),
  isEncryptionConfigured: jest.fn().mockReturnValue(false),
}));

jest.mock('../document-retention.service', () => ({
  assignRetention: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../document-ocr.service', () => ({
  indexDocument: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../document-preview.service', () => ({
  generatePreview: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../document-audit.service', () => ({
  recordDocumentAudit: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@api/utils/scoped-query', () => ({
  findScoped: jest.fn(),
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { validateDocumentUpload } from '../document-file-validation';
import { documentRoutes } from '../documents.controller';
import { uploadFile } from '../storage.service';

function makeMinimalValidPdf(): Buffer {
  return Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'ascii');
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeMinimalValidPng(extraChunks: Buffer[] = []): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0); // width = 1
  ihdrData.writeUInt32BE(1, 4); // height = 1
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // color type RGB
  const ihdr = makePngChunk('IHDR', ihdrData);
  const iend = makePngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, ...extraChunks, iend]);
}

function makeMinimalValidJpeg(segments: Buffer[] = []): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x00, 0x12, 0x34]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, ...segments, sos, eoi]);
}

function makeMinimalValidDicom(preambleFill = 0): Buffer {
  const buf = Buffer.alloc(140, preambleFill);
  buf.write('DICM', 128, 'ascii');
  return buf;
}

describe('validateDocumentUpload', () => {
  it('accepts valid PDF, PNG, JPEG, and DICOM payloads', () => {
    expect(
      validateDocumentUpload({
        originalname: 'lab-report.pdf',
        mimetype: 'application/pdf',
        buffer: makeMinimalValidPdf(),
      })
    ).toMatchObject({ valid: true, format: 'pdf', canonicalMimeType: 'application/pdf' });

    expect(
      validateDocumentUpload({
        originalname: 'scan.png',
        mimetype: 'image/png',
        buffer: makeMinimalValidPng(),
      })
    ).toMatchObject({ valid: true, format: 'png', canonicalMimeType: 'image/png' });

    expect(
      validateDocumentUpload({
        originalname: 'photo.jpg',
        mimetype: 'image/jpeg',
        buffer: makeMinimalValidJpeg(),
      })
    ).toMatchObject({ valid: true, format: 'jpeg', canonicalMimeType: 'image/jpeg' });

    expect(
      validateDocumentUpload({
        originalname: 'mri.dcm',
        mimetype: 'application/octet-stream',
        buffer: makeMinimalValidDicom(),
      })
    ).toMatchObject({ valid: true, format: 'dicom', canonicalMimeType: 'application/dicom' });
  });

  it('rejects extension and MIME mismatch (e.g. PNG declared as PDF or PDF declared as octet-stream)', () => {
    const res1 = validateDocumentUpload({
      originalname: 'report.pdf',
      mimetype: 'image/png',
      buffer: makeMinimalValidPdf(),
    });
    expect(res1.valid).toBe(false);

    const res2 = validateDocumentUpload({
      originalname: 'report.pdf',
      mimetype: 'application/octet-stream',
      buffer: makeMinimalValidPdf(),
    });
    expect(res2.valid).toBe(false);

    const res3 = validateDocumentUpload({
      originalname: 'scan.png',
      mimetype: 'image/png',
      buffer: makeMinimalValidPdf(),
    });
    expect(res3.valid).toBe(false);
    if (!res3.valid) expect(res3.code).toBe('INVALID_FILE_CONTENT');
  });

  it('rejects arbitrary text, HTML, and executables disguised with valid extensions', () => {
    const textAsPdf = validateDocumentUpload({
      originalname: 'fake.pdf',
      mimetype: 'application/pdf',
      buffer: Buffer.from('not really a pdf'),
    });
    expect(textAsPdf.valid).toBe(false);

    const htmlAsPdf = validateDocumentUpload({
      originalname: 'xss.pdf',
      mimetype: 'application/pdf',
      buffer: Buffer.from('<html><script>alert(1)</script></html>'),
    });
    expect(htmlAsPdf.valid).toBe(false);

    const peAsPng = validateDocumentUpload({
      originalname: 'payload.png',
      mimetype: 'image/png',
      buffer: Buffer.from('MZ\x90\x00binary-exe'),
    });
    expect(peAsPng.valid).toBe(false);
  });

  it('rejects prefix polyglots (GIF+PDF, HTML+PDF)', () => {
    const gifPdfPolyglot = Buffer.concat([
      Buffer.from('GIF89a\x01\x00\x01\x00'),
      makeMinimalValidPdf(),
    ]);
    const res1 = validateDocumentUpload({
      originalname: 'polyglot.pdf',
      mimetype: 'application/pdf',
      buffer: gifPdfPolyglot,
    });
    expect(res1.valid).toBe(false);

    const htmlPdfPolyglot = Buffer.concat([
      Buffer.from('<html><body></body></html>'),
      makeMinimalValidPdf(),
    ]);
    const res2 = validateDocumentUpload({
      originalname: 'polyglot.pdf',
      mimetype: 'application/pdf',
      buffer: htmlPdfPolyglot,
    });
    expect(res2.valid).toBe(false);
  });

  it('rejects appended polyglots (PNG+ZIP, JPEG+HTML, PDF+script)', () => {
    const pngZip = Buffer.concat([
      makeMinimalValidPng(),
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    ]);
    expect(
      validateDocumentUpload({
        originalname: 'poly.png',
        mimetype: 'image/png',
        buffer: pngZip,
      }).valid
    ).toBe(false);

    const jpegHtml = Buffer.concat([
      makeMinimalValidJpeg(),
      Buffer.from('<script>alert(1)</script>'),
    ]);
    expect(
      validateDocumentUpload({
        originalname: 'poly.jpg',
        mimetype: 'image/jpeg',
        buffer: jpegHtml,
      }).valid
    ).toBe(false);

    const pdfTrailing = Buffer.concat([
      makeMinimalValidPdf(),
      Buffer.from('<script>alert(1)</script>'),
    ]);
    expect(
      validateDocumentUpload({
        originalname: 'poly.pdf',
        mimetype: 'application/pdf',
        buffer: pdfTrailing,
      }).valid
    ).toBe(false);
  });

  it('rejects embedded metadata polyglots in PNG tEXt, JPEG COM, and PDF /JS', () => {
    const xssChunk = makePngChunk('tEXt', Buffer.from('Comment\0<script>alert(1)</script>'));
    expect(
      validateDocumentUpload({
        originalname: 'xss.png',
        mimetype: 'image/png',
        buffer: makeMinimalValidPng([xssChunk]),
      }).valid
    ).toBe(false);

    const commentPayload = Buffer.from('<script>alert(1)</script>');
    const comLen = Buffer.alloc(2);
    comLen.writeUInt16BE(commentPayload.length + 2, 0);
    const comSeg = Buffer.concat([Buffer.from([0xff, 0xfe]), comLen, commentPayload]);
    expect(
      validateDocumentUpload({
        originalname: 'xss.jpg',
        mimetype: 'image/jpeg',
        buffer: makeMinimalValidJpeg([comSeg]),
      }).valid
    ).toBe(false);

    const jsPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\n%%EOF'
    );
    expect(
      validateDocumentUpload({
        originalname: 'js.pdf',
        mimetype: 'application/pdf',
        buffer: jsPdf,
      }).valid
    ).toBe(false);
  });

  it('rejects DICOM preamble polyglots (PE, ZIP, HTML in first 128 bytes)', () => {
    const peDicom = makeMinimalValidDicom();
    peDicom.write('MZ', 0, 'ascii');
    expect(
      validateDocumentUpload({
        originalname: 'poly.dcm',
        mimetype: 'application/dicom',
        buffer: peDicom,
      }).valid
    ).toBe(false);

    const htmlDicom = makeMinimalValidDicom();
    htmlDicom.write('<html><script>alert(1)</script></html>', 0, 'ascii');
    expect(
      validateDocumentUpload({
        originalname: 'poly.dcm',
        mimetype: 'application/dicom',
        buffer: htmlDicom,
      }).valid
    ).toBe(false);
  });

  it('rejects path traversal and double-extension filenames', () => {
    expect(
      validateDocumentUpload({
        originalname: '../secret.pdf',
        mimetype: 'application/pdf',
        buffer: makeMinimalValidPdf(),
      }).valid
    ).toBe(false);

    expect(
      validateDocumentUpload({
        originalname: 'malware.exe.pdf',
        mimetype: 'application/pdf',
        buffer: makeMinimalValidPdf(),
      }).valid
    ).toBe(false);
  });
});

describe('POST /documents/upload HTTP validation', () => {
  const app = express();
  app.use('/documents', documentRoutes);

  beforeEach(() => jest.clearAllMocks());

  it('rejects spoofed PDF containing HTML/script before reaching storage', async () => {
    const res = await request(app)
      .post('/documents/upload')
      .field('patientId', '507f1f77bcf86cd799439012')
      .field('clinicId', '507f1f77bcf86cd799439011')
      .field('documentType', 'lab_result')
      .attach('file', Buffer.from('<html><script>alert(1)</script></html>'), {
        filename: 'report.pdf',
        contentType: 'application/pdf',
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidFileType');
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('rejects MIME/extension mismatch at multer filter', async () => {
    const res = await request(app)
      .post('/documents/upload')
      .field('patientId', '507f1f77bcf86cd799439012')
      .field('clinicId', '507f1f77bcf86cd799439011')
      .field('documentType', 'lab_result')
      .attach('file', makeMinimalValidPng(), {
        filename: 'report.pdf',
        contentType: 'image/png',
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('InvalidFileType');
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('uploads a valid PDF document and returns 201', async () => {
    const res = await request(app)
      .post('/documents/upload')
      .field('patientId', '507f1f77bcf86cd799439012')
      .field('clinicId', '507f1f77bcf86cd799439011')
      .field('documentType', 'lab_result')
      .attach('file', makeMinimalValidPdf(), {
        filename: 'report.pdf',
        contentType: 'application/pdf',
      });

    expect(res.status).toBe(201);
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });
});
