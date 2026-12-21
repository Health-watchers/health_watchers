'use client';

import React, { useState, useCallback, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Input, Select } from '@/components/ui';
import { queryKeys } from '@/lib/queryKeys';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { UnsavedChangesModal } from '@/components/UnsavedChangesModal';

export interface PatientFormData {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  sex: 'M' | 'F' | 'O';
  contactNumber: string;
  address: string;
}

export interface PatientFormProps {
  initialData?: Partial<PatientFormData>;
  isLoading?: boolean;
  onSubmit: (data: PatientFormData) => Promise<void>;
  onCancel: () => void;
}

const PatientForm = React.forwardRef<HTMLFormElement, PatientFormProps>(
  ({ initialData, isLoading = false, onSubmit, onCancel }, ref) => {
    const queryClient = useQueryClient();
    const [formData, setFormData] = useState<PatientFormData>({
      firstName: initialData?.firstName || '',
      lastName: initialData?.lastName || '',
      dateOfBirth: initialData?.dateOfBirth || '',
      sex: initialData?.sex || 'M',
      contactNumber: initialData?.contactNumber || '',
      address: initialData?.address || '',
    });

    const [errors, setErrors] = useState<Partial<Record<keyof PatientFormData, string>>>({});
    const [submitting, setSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState<string | null>(null);
    // Guards against overlapping submissions triggered before React re-renders
    // with the updated `submitting` state.
    const submittingRef = useRef(false);

    // Dirty state: becomes true as soon as any field changes from its initial value.
    const [isDirty, setIsDirty] = useState(false);
    const [showingCancelModal, setShowingCancelModal] = useState(false);
    const { showModal, confirmLeave, cancelLeave } = useUnsavedChangesGuard(
      isDirty,
      'You have unsaved patient changes. Are you sure you want to leave?'
    );

    const validateForm = useCallback((): boolean => {
      const newErrors: typeof errors = {};

      if (!formData.firstName.trim()) {
        newErrors.firstName = 'First name is required';
      }
      if (!formData.lastName.trim()) {
        newErrors.lastName = 'Last name is required';
      }
      if (!formData.dateOfBirth) {
        newErrors.dateOfBirth = 'Date of birth is required';
      }
      if (!formData.contactNumber.trim()) {
        newErrors.contactNumber = 'Contact number is required';
      }
      if (!formData.address.trim()) {
        newErrors.address = 'Address is required';
      }

      setErrors(newErrors);
      return Object.keys(newErrors).length === 0;
    }, [formData]);

    const handleChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
        const { name, value } = e.target;
        setFormData((prev) => ({
          ...prev,
          [name]: value,
        }));
        setIsDirty(true);
        setSubmitError(null);
        // Clear error when user starts typing
        if (errors[name as keyof PatientFormData]) {
          setErrors((prev) => ({
            ...prev,
            [name]: undefined,
          }));
        }
      },
      [errors]
    );

    const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();

      if (submittingRef.current || submitting || isLoading) {
        return;
      }

      if (!validateForm()) {
        return;
      }

      submittingRef.current = true;
      setSubmitting(true);
      setSubmitError(null);
      try {
        await onSubmit(formData);
        setIsDirty(false);
        // Invalidate patient list queries after successful submission
        await queryClient.invalidateQueries({ queryKey: queryKeys.patients.all });
      } catch (error) {
        // Preserve all unsaved form values; only surface validation errors.
        // Never log raw patient values (PHI) — log non-sensitive metadata only.
        const { fieldErrors, message } = extractServerErrors(error);
        if (Object.keys(fieldErrors).length > 0) {
          setErrors((prev) => ({ ...prev, ...fieldErrors }));
        }
        setSubmitError(message);
        // Keep the unsaved-changes guard active after a failed submission.
        setIsDirty(true);
        console.error('Patient form submission failed', {
          type: error instanceof Error ? error.name : typeof error,
          status: getErrorStatus(error),
        });
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    };

    return (
      <>
        <form ref={ref} onSubmit={handleSubmit} className="space-y-4">
        {/* First Name */}
        <Input
          label="First Name"
          name="firstName"
          placeholder="John"
          value={formData.firstName}
          onChange={handleChange}
          error={errors.firstName}
          disabled={submitting || isLoading}
          required
        />

        {/* Last Name */}
        <Input
          label="Last Name"
          name="lastName"
          placeholder="Doe"
          value={formData.lastName}
          onChange={handleChange}
          error={errors.lastName}
          disabled={submitting || isLoading}
          required
        />

        {/* Date of Birth */}
        <Input
          label="Date of Birth"
          type="date"
          name="dateOfBirth"
          value={formData.dateOfBirth}
          onChange={handleChange}
          error={errors.dateOfBirth}
          disabled={submitting || isLoading}
          required
        />

        {/* Sex */}
        <Select
          label="Sex"
          name="sex"
          value={formData.sex}
          onChange={handleChange}
          error={errors.sex}
          disabled={submitting || isLoading}
          options={[
            { value: 'M', label: 'Male' },
            { value: 'F', label: 'Female' },
            { value: 'O', label: 'Other' },
          ]}
          required
        />

        {/* Contact Number */}
        <Input
          label="Contact Number"
          type="tel"
          name="contactNumber"
          placeholder="+1 (555) 123-4567"
          value={formData.contactNumber}
          onChange={handleChange}
          error={errors.contactNumber}
          disabled={submitting || isLoading}
          required
        />

        {/* Address */}
        <Input
          label="Address"
          name="address"
          placeholder="123 Main Street, City, State 12345"
          value={formData.address}
          onChange={handleChange}
          error={errors.address}
          disabled={submitting || isLoading}
          required
        />

        {/* Server-side submission error */}
        {submitError && (
          <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {submitError}
          </div>
        )}

        {/* Footer with action buttons */}
        <div className="flex gap-3 pt-6">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              if (isDirty) {
                // guardedPush with an empty string signals "no URL" — we handle
                // the confirm callback manually via onConfirm below.
                setShowingCancelModal(true);
              } else {
                onCancel();
              }
            }}
            disabled={submitting || isLoading}
            className="flex-1"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={submitting || isLoading}
            className="flex-1"
          >
            {submitting || isLoading ? 'Saving...' : 'Save Patient'}
          </Button>
        </div>
      </form>

      {/* ── Unsaved Changes Modal ── */}
      <UnsavedChangesModal
        isOpen={showModal || showingCancelModal}
        onConfirm={() => {
          setShowingCancelModal(false);
          // confirmLeave handles URL-based navigation; for Cancel we call onCancel directly.
          if (showModal) {
            confirmLeave();
          } else {
            setIsDirty(false);
            onCancel();
          }
        }}
        onCancel={() => {
          setShowingCancelModal(false);
          cancelLeave();
        }}
      />
      </>
    );
  }
);

PatientForm.displayName = 'PatientForm';

const GENERIC_SUBMIT_ERROR = 'Unable to save patient. Please check the form and try again.';

const PATIENT_FIELD_KEYS: ReadonlyArray<keyof PatientFormData> = [
  'firstName',
  'lastName',
  'dateOfBirth',
  'sex',
  'contactNumber',
  'address',
];

function isPatientField(key: string): key is keyof PatientFormData {
  return (PATIENT_FIELD_KEYS as ReadonlyArray<string>).includes(key);
}

function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.response?.status === 'number') return candidate.response.status;
  return undefined;
}

/**
 * Normalizes an unknown server error payload into field-level errors and a
 * safe, generic message. Malformed or unexpected payloads fall back to a
 * generic message without exposing raw server data.
 */
function extractServerErrors(error: unknown): {
  fieldErrors: Partial<Record<keyof PatientFormData, string>>;
  message: string;
} {
  const fieldErrors: Partial<Record<keyof PatientFormData, string>> = {};
  let message = GENERIC_SUBMIT_ERROR;

  if (typeof error !== 'object' || error === null) {
    return { fieldErrors, message };
  }

  const payload = error as {
    message?: unknown;
    fieldErrors?: unknown;
    errors?: unknown;
    response?: { data?: unknown };
  };

  const rawErrors = payload.fieldErrors ?? payload.errors ?? payload.response?.data;

  if (typeof rawErrors === 'object' && rawErrors !== null && !Array.isArray(rawErrors)) {
    const record = rawErrors as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (!isPatientField(key)) continue;
      if (typeof value === 'string' && value.trim()) {
        fieldErrors[key] = value;
      } else if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) {
        fieldErrors[key] = value[0];
      }
    }
  }

  if (typeof payload.message === 'string' && payload.message.trim()) {
    message = payload.message;
  }

  return { fieldErrors, message };
}

export { PatientForm };
