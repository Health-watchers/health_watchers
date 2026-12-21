/**
 * Focused coverage for issue #2095. `getDownloadUrl`'s signature used to be
 * `(storageKey: string)` only, so callers that asked for a shorter-lived
 * presigned URL (documents.controller.ts's 5-minute download link,
 * attachments.controller.ts's 15-minute one) silently got the module's
 * 15-minute default instead — the client is told the URL expires sooner
 * than the S3 signature actually allows, so it stays redeemable past the
 * point the system believes the authorization has expired.
 */
jest.mock('@health-watchers/config', () => ({
  config: {
    storage: {
      driver: 's3',
      s3Bucket: 'test-bucket',
      s3Region: 'us-east-1',
      s3AccessKey: 'test-key',
      s3SecretKey: 'test-secret',
      localUploadDir: '/tmp/uploads',
    },
  },
}));

const mockGetSignedUrl = jest.fn().mockResolvedValue('https://signed.example/url');
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: mockGetSignedUrl,
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({})),
  GetObjectCommand: jest.fn().mockImplementation((args) => args),
  PutObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
}));

import { getDownloadUrl } from '../storage.service';

describe('getDownloadUrl', () => {
  afterEach(() => jest.clearAllMocks());

  it('forwards an explicit ttl to the presigned URL instead of the 15-minute default', async () => {
    await getDownloadUrl('encounters/e1/attachments/f1', 5 * 60);

    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { expiresIn: 5 * 60 }
    );
  });

  it('falls back to the 15-minute default when no ttl is given', async () => {
    await getDownloadUrl('encounters/e1/attachments/f1');

    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { expiresIn: 15 * 60 }
    );
  });
});
