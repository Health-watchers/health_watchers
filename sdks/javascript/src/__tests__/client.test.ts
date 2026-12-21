import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { HealthWatchersClient } from '../client';

vi.mock('axios');

function createMockAxiosInstance() {
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    interceptors: {
      request: { use: vi.fn() },
      response: { use: vi.fn() },
    },
  };
}

describe('HealthWatchersClient extended resources (#1838)', () => {
  let mockHttp: ReturnType<typeof createMockAxiosInstance>;
  let client: HealthWatchersClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHttp = createMockAxiosInstance();
    vi.mocked(axios.create).mockReturnValue(mockHttp as unknown as ReturnType<typeof axios.create>);
    client = new HealthWatchersClient({
      baseUrl: 'https://api.healthwatchers.com/api/v1',
      apiKey: 'hw_test_key',
    });
  });

  describe('encounters', () => {
    it('creates, gets, lists, updates, and deletes encounters', async () => {
      const encounter = {
        id: 'enc-1',
        patientId: 'pat-1',
        doctorId: 'doc-1',
        clinicId: 'clinic-1',
        chiefComplaint: 'Persistent cough',
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      };

      mockHttp.post.mockResolvedValue({ data: { status: 'success', data: encounter } });
      mockHttp.get.mockResolvedValueOnce({ data: { status: 'success', data: encounter } });
      mockHttp.get.mockResolvedValueOnce({
        data: { status: 'success', data: [encounter], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } },
      });
      mockHttp.patch.mockResolvedValue({
        data: { status: 'success', data: { ...encounter, diagnosis: 'Bronchitis' } },
      });
      mockHttp.delete.mockResolvedValue({ data: {} });

      const created = await client.encounters.create({
        patientId: 'pat-1',
        chiefComplaint: 'Persistent cough',
      });
      expect(created.id).toBe('enc-1');
      expect(mockHttp.post).toHaveBeenCalledWith('/encounters', {
        patientId: 'pat-1',
        chiefComplaint: 'Persistent cough',
      });

      const fetched = await client.encounters.get('enc-1');
      expect(fetched.chiefComplaint).toBe('Persistent cough');

      const listed = await client.encounters.list({ patientId: 'pat-1', page: 1 });
      expect(listed.data).toHaveLength(1);

      const updated = await client.encounters.update('enc-1', { diagnosis: 'Bronchitis' });
      expect(updated.diagnosis).toBe('Bronchitis');

      await client.encounters.delete('enc-1');
      expect(mockHttp.delete).toHaveBeenCalledWith('/encounters/enc-1');
    });
  });

  describe('labResults', () => {
    it('creates, lists critical, submits results, acknowledges, and reviews lab results', async () => {
      const lab = {
        id: 'lab-1',
        patientId: 'pat-1',
        clinicId: 'clinic-1',
        testName: 'Complete Blood Count',
        status: 'ordered',
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      };

      mockHttp.post.mockResolvedValueOnce({ data: { status: 'success', data: lab } });
      mockHttp.get.mockResolvedValueOnce({ data: { status: 'success', data: [lab] } });
      mockHttp.put.mockResolvedValueOnce({
        data: { status: 'success', data: { ...lab, status: 'completed', isCritical: true } },
      });
      mockHttp.post.mockResolvedValueOnce({
        data: { status: 'success', data: { ...lab, acknowledgedAt: '2026-12-18T01:00:00.000Z' } },
      });
      mockHttp.post.mockResolvedValueOnce({
        data: { status: 'success', data: { ...lab, status: 'reviewed' } },
      });

      const created = await client.labResults.create({
        patientId: 'pat-1',
        testName: 'Complete Blood Count',
      });
      expect(created.id).toBe('lab-1');

      const critical = await client.labResults.listCritical();
      expect(critical).toHaveLength(1);
      expect(mockHttp.get).toHaveBeenCalledWith('/lab-results/critical');

      const submitted = await client.labResults.submitResults('lab-1', {
        results: [{ name: 'WBC', value: 18.2, unit: 'K/uL', flag: 'critical' }],
        isCritical: true,
      });
      expect(submitted.isCritical).toBe(true);

      const acked = await client.labResults.acknowledge('lab-1', 'Notified attending');
      expect(acked.acknowledgedAt).toBeDefined();

      const reviewed = await client.labResults.review('lab-1');
      expect(reviewed.status).toBe('reviewed');
    });
  });

  describe('documents', () => {
    it('lists, fetches metadata, download info, versions, updates, and deletes documents', async () => {
      const doc = {
        id: 'doc-1',
        clinicId: 'clinic-1',
        title: 'Discharge Summary',
        fileName: 'discharge.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 20480,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      };

      mockHttp.get
        .mockResolvedValueOnce({
          data: { status: 'success', data: [doc], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } },
        })
        .mockResolvedValueOnce({ data: { status: 'success', data: doc } })
        .mockResolvedValueOnce({
          data: { status: 'success', data: { url: 'https://storage.example/doc-1' } },
        })
        .mockResolvedValueOnce({
          data: { status: 'success', data: [{ version: 1, fileName: 'discharge.pdf', sizeBytes: 20480, createdAt: doc.createdAt }] },
        });
      mockHttp.patch.mockResolvedValueOnce({
        data: { status: 'success', data: { ...doc, title: 'Updated Summary' } },
      });
      mockHttp.delete.mockResolvedValueOnce({ data: {} });

      const listed = await client.documents.list({ category: 'discharge' });
      expect(listed.data).toHaveLength(1);

      const fetched = await client.documents.get('doc-1');
      expect(fetched.fileName).toBe('discharge.pdf');

      const download = await client.documents.getDownloadInfo('doc-1');
      expect(download.url).toBe('https://storage.example/doc-1');

      const versions = await client.documents.listVersions('doc-1');
      expect(versions[0]?.version).toBe(1);

      const updated = await client.documents.update('doc-1', { title: 'Updated Summary' });
      expect(updated.title).toBe('Updated Summary');

      await client.documents.delete('doc-1');
      expect(mockHttp.delete).toHaveBeenCalledWith('/documents/doc-1');
    });
  });

  describe('webhooks', () => {
    it('creates, lists, lists events, updates, lists deliveries, and deletes webhooks', async () => {
      const hook = {
        id: 'wh-1',
        clinicId: 'clinic-1',
        url: 'https://integrator.example/webhooks',
        events: ['encounter.created', 'lab_result.critical'],
        isActive: true,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      };

      mockHttp.post.mockResolvedValueOnce({ data: { status: 'success', data: hook } });
      mockHttp.get
        .mockResolvedValueOnce({ data: { status: 'success', data: [hook] } })
        .mockResolvedValueOnce({ data: { status: 'success', data: ['encounter.created'] } })
        .mockResolvedValueOnce({
          data: { status: 'success', data: [{ id: 'del-1', webhookId: 'wh-1', event: 'encounter.created', success: true, attemptCount: 1, createdAt: hook.createdAt }], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } },
        });
      mockHttp.patch.mockResolvedValueOnce({
        data: { status: 'success', data: { ...hook, isActive: false } },
      });
      mockHttp.delete.mockResolvedValueOnce({ data: {} });

      const created = await client.webhooks.create({
        url: hook.url,
        events: hook.events,
      });
      expect(created.id).toBe('wh-1');

      const list = await client.webhooks.list();
      expect(list).toHaveLength(1);

      const events = await client.webhooks.listEvents();
      expect(events).toContain('encounter.created');

      const deliveries = await client.webhooks.listDeliveries('wh-1');
      expect(deliveries.data).toHaveLength(1);

      const updated = await client.webhooks.update('wh-1', { isActive: false });
      expect(updated.isActive).toBe(false);

      await client.webhooks.delete('wh-1');
      expect(mockHttp.delete).toHaveBeenCalledWith('/webhooks/wh-1');
    });
  });
});
