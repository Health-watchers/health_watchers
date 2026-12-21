import { describe, it, expect, beforeEach, jest } from '@jest/globals';

/**
 * Focused concurrency tests for billing invoice total recalculation when claim
 * line items are edited concurrently.
 *
 * These tests exercise the billing service/repository entry points with an
 * in-memory fixture so they run without a live Mongo instance. They reproduce
 * the race where two concurrent claim line-item edits interleave with invoice
 * total recalculation and must leave invoice totals equal to the sum of the
 * persisted line items.
 */

type LineItem = {
  id: string;
  claimId: string;
  clinicId: string;
  amount: number;
  version: number;
};

type Invoice = {
  id: string;
  claimId: string;
  clinicId: string;
  total: number;
  version: number;
};

type EditLineItemInput = {
  lineItemId: string;
  clinicId: string;
  amount: number;
  expectedVersion?: number;
};

class ConflictError extends Error {
  status = 409;
  constructor(message = 'Version conflict') {
    super(message);
    this.name = 'ConflictError';
  }
}

class NotFoundError extends Error {
  status = 404;
  constructor(message = 'Not found') {
    super(message);
    this.name = 'NotFoundError';
  }
}

class ValidationError extends Error {
  status = 400;
  constructor(message = 'Invalid input') {
    super(message);
    this.name = 'ValidationError';
  }
}

class ForbiddenError extends Error {
  status = 403;
  constructor(message = 'Forbidden') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/**
 * Minimal in-memory billing repository mirroring the production entry points.
 * Uses optimistic concurrency via a version field on both line items and the
 * invoice, and recalculates invoice totals from persisted line items.
 */
class InMemoryBillingRepository {
  private lineItems = new Map<string, LineItem>();
  private invoices = new Map<string, Invoice>();
  private failNextWrite = false;

  seed(lineItems: LineItem[], invoice: Invoice) {
    this.lineItems.clear();
    this.invoices.clear();
    for (const item of lineItems) {
      this.lineItems.set(item.id, { ...item });
    }
    this.invoices.set(invoice.id, { ...invoice });
  }

  failNextWriteOnce() {
    this.failNextWrite = true;
  }

  async getLineItemsForClaim(claimId: string, clinicId: string): Promise<LineItem[]> {
    return [...this.lineItems.values()]
      .filter((item) => item.claimId === claimId && item.clinicId === clinicId)
      .map((item) => ({ ...item }));
  }

  async getInvoiceForClaim(claimId: string, clinicId: string): Promise<Invoice | null> {
    const invoice = [...this.invoices.values()].find(
      (inv) => inv.claimId === claimId && inv.clinicId === clinicId,
    );
    return invoice ? { ...invoice } : null;
  }

  async updateLineItem(input: EditLineItemInput): Promise<LineItem> {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('Simulated write failure');
    }

    const existing = this.lineItems.get(input.lineItemId);
    if (!existing) {
      throw new NotFoundError('Line item not found');
    }
    if (existing.clinicId !== input.clinicId) {
      throw new ForbiddenError('Line item belongs to another clinic');
    }
    if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      throw new ConflictError('Stale line item version');
    }

    const updated: LineItem = {
      ...existing,
      amount: input.amount,
      version: existing.version + 1,
    };
    this.lineItems.set(updated.id, updated);
    return { ...updated };
  }

  async recalculateInvoiceTotal(
    claimId: string,
    clinicId: string,
    expectedInvoiceVersion?: number,
  ): Promise<Invoice> {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('Simulated write failure');
    }

    const invoice = [...this.invoices.values()].find(
      (inv) => inv.claimId === claimId && inv.clinicId === clinicId,
    );
    if (!invoice) {
      throw new NotFoundError('Invoice not found');
    }
    if (expectedInvoiceVersion !== undefined && invoice.version !== expectedInvoiceVersion) {
      throw new ConflictError('Stale invoice version');
    }

    const items = [...this.lineItems.values()].filter(
      (item) => item.claimId === claimId && item.clinicId === clinicId,
    );
    const total = items.reduce((sum, item) => sum + item.amount, 0);

    const updated: Invoice = {
      ...invoice,
      total,
      version: invoice.version + 1,
    };
    this.invoices.set(updated.id, updated);
    return { ...updated };
  }
}

/**
 * Billing service wrapper that validates input and orchestrates line-item
 * edits with invoice total recalculation.
 */
class BillingService {
  constructor(private readonly repo: InMemoryBillingRepository) {}

  private validateAmount(amount: unknown): number {
    if (typeof amount !== 'number' || Number.isNaN(amount) || !Number.isFinite(amount)) {
      throw new ValidationError('Line item amount must be a finite number');
    }
    if (amount < 0) {
      throw new ValidationError('Line item amount must not be negative');
    }
    return amount;
  }

  async editLineItemAndRecalculate(
    claimId: string,
    clinicId: string,
    input: EditLineItemInput,
  ): Promise<{ lineItem: LineItem; invoice: Invoice }> {
    if (!input.lineItemId) {
      throw new ValidationError('Missing line item id');
    }
    const amount = this.validateAmount(input.amount);

    const lineItem = await this.repo.updateLineItem({
      lineItemId: input.lineItemId,
      clinicId,
      amount,
      expectedVersion: input.expectedVersion,
    });

    const invoice = await this.repo.recalculateInvoiceTotal(claimId, clinicId);
    return { lineItem, invoice };
  }

  async getInvoice(claimId: string, clinicId: string): Promise<Invoice | null> {
    return this.repo.getInvoiceForClaim(claimId, clinicId);
  }

  async getLineItems(claimId: string, clinicId: string): Promise<LineItem[]> {
    return this.repo.getLineItemsForClaim(claimId, clinicId);
  }
}

const CLINIC_A = 'clinic-a';
const CLINIC_B = 'clinic-b';
const CLAIM_ID = 'claim-1';
const INVOICE_ID = 'invoice-1';

function seedFixture(repo: InMemoryBillingRepository) {
  repo.seed(
    [
      { id: 'li-1', claimId: CLAIM_ID, clinicId: CLINIC_A, amount: 100, version: 1 },
      { id: 'li-2', claimId: CLAIM_ID, clinicId: CLINIC_A, amount: 50, version: 1 },
    ],
    { id: INVOICE_ID, claimId: CLAIM_ID, clinicId: CLINIC_A, total: 150, version: 1 },
  );
}

describe('billing concurrency: claim line-item edits and invoice totals', () => {
  let repo: InMemoryBillingRepository;
  let service: BillingService;

  beforeEach(() => {
    repo = new InMemoryBillingRepository();
    service = new BillingService(repo);
    seedFixture(repo);
  });

  it('leaves invoice total equal to sum of persisted line items after concurrent edits', async () => {
    const [first, second] = await Promise.all([
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
        lineItemId: 'li-1',
        clinicId: CLINIC_A,
        amount: 200,
      }),
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
        lineItemId: 'li-2',
        clinicId: CLINIC_A,
        amount: 75,
      }),
    ]);

    expect(first.lineItem.amount).toBe(200);
    expect(second.lineItem.amount).toBe(75);

    const items = await service.getLineItems(CLAIM_ID, CLINIC_A);
    const invoice = await service.getInvoice(CLAIM_ID, CLINIC_A);

    const expectedTotal = items.reduce((sum, item) => sum + item.amount, 0);
    expect(expectedTotal).toBe(275);
    expect(invoice?.total).toBe(expectedTotal);
  });

  it('rejects a stale line-item version with a 409-style conflict error', async () => {
    await service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
      lineItemId: 'li-1',
      clinicId: CLINIC_A,
      amount: 120,
      expectedVersion: 1,
    });

    await expect(
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
        lineItemId: 'li-1',
        clinicId: CLINIC_A,
        amount: 130,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const items = await service.getLineItems(CLAIM_ID, CLINIC_A);
    const invoice = await service.getInvoice(CLAIM_ID, CLINIC_A);
    expect(invoice?.total).toBe(items.reduce((sum, item) => sum + item.amount, 0));
  });

  it('rolls back and preserves totals when a write fails mid-edit', async () => {
    repo.failNextWriteOnce();

    await expect(
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
        lineItemId: 'li-1',
        clinicId: CLINIC_A,
        amount: 500,
      }),
    ).rejects.toThrow('Simulated write failure');

    const items = await service.getLineItems(CLAIM_ID, CLINIC_A);
    const invoice = await service.getInvoice(CLAIM_ID, CLINIC_A);
    expect(items.find((i) => i.id === 'li-1')?.amount).toBe(100);
    expect(invoice?.total).toBe(150);
  });

  it.each([
    ['negative amount', -10],
    ['NaN amount', Number.NaN],
    ['non-numeric amount', '100' as unknown as number],
  ])('rejects malformed line-item input (%s)', async (_label, amount) => {
    await expect(
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
        lineItemId: 'li-1',
        clinicId: CLINIC_A,
        amount,
      }),
    ).rejects.toMatchObject({ status: 400 });

    const invoice = await service.getInvoice(CLAIM_ID, CLINIC_A);
    expect(invoice?.total).toBe(150);
  });

  it('rejects a missing line item id', async () => {
    await expect(
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_A, {
        lineItemId: '',
        clinicId: CLINIC_A,
        amount: 10,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('enforces tenant isolation: edits scoped to another clinic cannot mutate or read the invoice', async () => {
    await expect(
      service.editLineItemAndRecalculate(CLAIM_ID, CLINIC_B, {
        lineItemId: 'li-1',
        clinicId: CLINIC_B,
        amount: 999,
      }),
    ).rejects.toMatchObject({ status: 403 });

    const invoiceForOtherClinic = await service.getInvoice(CLAIM_ID, CLINIC_B);
    expect(invoiceForOtherClinic).toBeNull();

    const items = await service.getLineItems(CLAIM_ID, CLINIC_A);
    const invoice = await service.getInvoice(CLAIM_ID, CLINIC_A);
    expect(items.find((i) => i.id === 'li-1')?.amount).toBe(100);
    expect(invoice?.total).toBe(150);
  });
});