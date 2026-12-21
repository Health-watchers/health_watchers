import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import PatientForm from './PatientForm';

// Mock the unsaved-changes guard so tests can assert on its behavior without
// depending on router internals.
const unsavedChangesGuard = vi.fn();
vi.mock('@/hooks/useUnsavedChangesGuard', () => ({
  useUnsavedChangesGuard: (...args: unknown[]) => unsavedChangesGuard(...args),
}));

// Mock toast notifications to keep assertions focused on form state.
const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({
    toast: (opts: { variant?: string; title?: string; description?: string }) => {
      if (opts?.variant === 'destructive') {
        toastError(opts);
      } else {
        toastSuccess(opts);
      }
    },
  }),
}));

// Mock the logger so we can assert PHI is never logged.
const loggerError = vi.fn();
const loggerWarn = vi.fn();
const loggerInfo = vi.fn();
vi.mock('@/lib/logger', () => ({
  logger: {
    error: (...args: unknown[]) => loggerError(...args),
    warn: (...args: unknown[]) => loggerWarn(...args),
    info: (...args: unknown[]) => loggerInfo(...args),
  },
}));

const PHI_FIRST_NAME = 'Aurelia';
const PHI_LAST_NAME = 'Voss';
const PHI_EMAIL = 'aurelia.voss@example.test';
const PHI_PHONE = '555-0100';

function renderForm(onSubmit: (values: Record<string, unknown>) => Promise<unknown>) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const invalidateQueriesSpy = vi.spyOn(queryClient, 'invalidateQueries');

  const utils = render(
    <QueryClientProvider client={queryClient}>
      <PatientForm onSubmit={onSubmit} />
    </QueryClientProvider>,
  );

  return { ...utils, queryClient, invalidateQueriesSpy };
}

async function fillRequiredFields(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/first name/i), PHI_FIRST_NAME);
  await user.type(screen.getByLabelText(/last name/i), PHI_LAST_NAME);
  await user.type(screen.getByLabelText(/email/i), PHI_EMAIL);
  await user.type(screen.getByLabelText(/phone/i), PHI_PHONE);
}

describe('PatientForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('submits values, clears dirty state, and invalidates patient queries on success', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue({ id: 'patient-123' });
    const { invalidateQueriesSpy } = renderForm(onSubmit);

    await fillRequiredFields(user);

    // Form should be dirty before submission.
    expect(unsavedChangesGuard).toHaveBeenLastCalledWith(
      expect.objectContaining({ isDirty: true }),
    );

    await user.click(screen.getByRole('button', { name: /save|submit/i }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        firstName: PHI_FIRST_NAME,
        lastName: PHI_LAST_NAME,
        email: PHI_EMAIL,
        phone: PHI_PHONE,
      }),
    );

    // Patient queries should be invalidated after a successful save.
    await waitFor(() => {
      expect(invalidateQueriesSpy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: expect.arrayContaining(['patients']) }),
      );
    });

    // Dirty state should be cleared after successful submission.
    await waitFor(() => {
      expect(unsavedChangesGuard).toHaveBeenLastCalledWith(
        expect.objectContaining({ isDirty: false }),
      );
    });

    expect(toastError).not.toHaveBeenCalled();
  });

  it('preserves unsaved form values and surfaces field errors on server validation failure', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue({
      status: 422,
      fieldErrors: {
        email: 'Email address is already in use',
        phone: 'Phone number format is invalid',
      },
    });
    const { invalidateQueriesSpy } = renderForm(onSubmit);

    await fillRequiredFields(user);
    await user.click(screen.getByRole('button', { name: /save|submit/i }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    // Field-level errors should be surfaced to the user.
    await waitFor(() => {
      expect(screen.getByText(/email address is already in use/i)).toBeInTheDocument();
      expect(screen.getByText(/phone number format is invalid/i)).toBeInTheDocument();
    });

    // Unsaved form values must be preserved after the failure.
    expect(screen.getByLabelText(/first name/i)).toHaveValue(PHI_FIRST_NAME);
    expect(screen.getByLabelText(/last name/i)).toHaveValue(PHI_LAST_NAME);
    expect(screen.getByLabelText(/email/i)).toHaveValue(PHI_EMAIL);
    expect(screen.getByLabelText(/phone/i)).toHaveValue(PHI_PHONE);

    // Form remains dirty so the unsaved-changes guard still protects the user.
    expect(unsavedChangesGuard).toHaveBeenLastCalledWith(
      expect.objectContaining({ isDirty: true }),
    );

    // Failed submission must not invalidate patient queries.
    expect(invalidateQueriesSpy).not.toHaveBeenCalled();
  });

  it('prevents duplicate or overlapping submissions while a submit is in flight', async () => {
    const user = userEvent.setup();
    let resolveSubmit: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveSubmit = resolve;
    });
    const onSubmit = vi.fn().mockReturnValue(pending);
    renderForm(onSubmit);

    await fillRequiredFields(user);

    const submitButton = screen.getByRole('button', { name: /save|submit/i });

    // Trigger multiple rapid submissions.
    fireEvent.click(submitButton);
    fireEvent.click(submitButton);
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    // Button should be disabled while submission is in flight.
    expect(submitButton).toBeDisabled();

    resolveSubmit({ id: 'patient-123' });

    await waitFor(() => {
      expect(submitButton).not.toBeDisabled();
    });

    // No additional submissions should have been triggered.
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // State remains consistent: dirty state cleared after completion.
    await waitFor(() => {
      expect(unsavedChangesGuard).toHaveBeenLastCalledWith(
        expect.objectContaining({ isDirty: false }),
      );
    });
  });

  it('handles malformed server error payloads defensively without losing form state or logging PHI', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue({
      status: 500,
      // Malformed payload: unexpected shapes and types.
      fieldErrors: null,
      message: undefined,
      data: 'not-an-object',
    });
    const { invalidateQueriesSpy } = renderForm(onSubmit);

    await fillRequiredFields(user);
    await user.click(screen.getByRole('button', { name: /save|submit/i }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    // A generic error should be surfaced without crashing.
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });

    // Form values must be preserved despite the malformed error.
    expect(screen.getByLabelText(/first name/i)).toHaveValue(PHI_FIRST_NAME);
    expect(screen.getByLabelText(/last name/i)).toHaveValue(PHI_LAST_NAME);
    expect(screen.getByLabelText(/email/i)).toHaveValue(PHI_EMAIL);
    expect(screen.getByLabelText(/phone/i)).toHaveValue(PHI_PHONE);

    // Form remains dirty.
    expect(unsavedChangesGuard).toHaveBeenLastCalledWith(
      expect.objectContaining({ isDirty: true }),
    );

    // Queries must not be invalidated on failure.
    expect(invalidateQueriesSpy).not.toHaveBeenCalled();

    // PHI must never be logged.
    const allLoggedArgs = [
      ...loggerError.mock.calls,
      ...loggerWarn.mock.calls,
      ...loggerInfo.mock.calls,
    ].flat();
    const serializedLogs = allLoggedArgs
      .map((arg) => {
        try {
          return typeof arg === 'string' ? arg : JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .join(' ');

    expect(serializedLogs).not.toContain(PHI_FIRST_NAME);
    expect(serializedLogs).not.toContain(PHI_LAST_NAME);
    expect(serializedLogs).not.toContain(PHI_EMAIL);
    expect(serializedLogs).not.toContain(PHI_PHONE);
  });
});