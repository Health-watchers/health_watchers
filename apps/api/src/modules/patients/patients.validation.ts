import { z } from 'zod';

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

const dateOfBirth = z
  .string()
  .min(1, 'Date of birth is required')
  .refine((v) => !isNaN(Date.parse(v)), { message: 'Invalid date format' })
  .refine((v) => new Date(v) <= new Date(), { message: 'Date of birth cannot be in the future' })
  .refine(
    (v) => {
      const age = (Date.now() - new Date(v).getTime()) / (1000 * 60 * 60 * 24 * 365.25);
      return age < 150;
    },
    { message: 'Patient age must be less than 150 years' }
  );

// Accepts E.164 (+1234567890) or common local formats (digits, spaces, dashes, parens)
const contactNumber = z
  .string()
  .regex(/^\+?[\d\s\-().]{7,20}$/, 'Invalid phone number format')
  .optional();

// National identity number (PHI — encrypted at rest, searchable via blind index)
const nationalId = z.string().min(1).max(64).optional();

// Insurance member number (PHI — encrypted at rest, searchable via blind index)
const insuranceNumber = z.string().min(1).max(64).optional();

export const createPatientSchema = z.object({
  firstName: z.string().min(1, 'First name is required'),
  lastName: z.string().min(1, 'Last name is required'),
  dateOfBirth,
  sex: z.enum(['M', 'F', 'O'], { errorMap: () => ({ message: 'Sex must be M, F, or O' }) }),
  contactNumber,
  /** Alias for `contactNumber`; mapped in the service layer. */
  phone: contactNumber,
  address: z.string().optional(),
  nationalId,
  insuranceNumber,
});

export const updatePatientSchema = createPatientSchema
  .partial()
  .refine((d) => Object.keys(d).length > 0, { message: 'At least one field is required' });

export const patientQuerySchema = z.object({
  page: z.coerce
    .number({ invalid_type_error: 'Page must be a positive integer' })
    .int('Page must be a positive integer')
    .min(1, 'Page must be at least 1')
    .optional(),
  limit: z.coerce
    .number({ invalid_type_error: 'Limit must be an integer between 1 and 100' })
    .int('Limit must be an integer between 1 and 100')
    .min(1, 'Limit must be at least 1')
    .max(100, 'Limit must not exceed 100')
    .optional(),
  clinicId: z.string().regex(objectIdRegex, 'Invalid clinicId format').optional(),
  q: z.string().trim().max(100, 'Search query must not exceed 100 characters').optional(),
});

export const patientSearchQuerySchema = patientQuerySchema.extend({
  q: z.string().max(100, 'Search query must not exceed 100 characters').optional(),
  sex: z
    .enum(['M', 'F', 'O'], { errorMap: () => ({ message: 'Sex filter must be M, F, or O' }) })
    .optional(),
  minAge: z.coerce
    .number({ invalid_type_error: 'minAge must be an integer between 0 and 150' })
    .int('minAge must be an integer between 0 and 150')
    .min(0, 'minAge must be at least 0')
    .max(150, 'minAge must not exceed 150')
    .optional(),
  maxAge: z.coerce
    .number({ invalid_type_error: 'maxAge must be an integer between 0 and 150' })
    .int('maxAge must be an integer between 0 and 150')
    .min(0, 'maxAge must be at least 0')
    .max(150, 'maxAge must not exceed 150')
    .optional(),
  active: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v !== 'false')),
  registeredAfter: z
    .string()
    .optional()
    .refine((v) => !v || !isNaN(Date.parse(v)), { message: 'Invalid registeredAfter date' }),
  registeredBefore: z
    .string()
    .optional()
    .refine((v) => !v || !isNaN(Date.parse(v)), { message: 'Invalid registeredBefore date' }),
});

const noMixedPagination = (q: {
  cursor?: string | undefined;
  page?: number | undefined;
  offset?: number | undefined;
}): boolean => !(q.cursor !== undefined && (q.page !== undefined || q.offset !== undefined));

export const patientQuerySchema = patientQueryBaseSchema.refine(noMixedPagination, {
  message: 'Cannot combine cursor with page or offset pagination parameters',
});

export const patientSearchQuerySchema = patientQueryBaseSchema
  .extend({
    minAge: z.coerce.number().int().min(0).max(150).optional(),
    maxAge: z.coerce.number().int().min(0).max(150).optional(),
    registeredAfter: z
      .string()
      .optional()
      .refine((v) => !v || !isNaN(Date.parse(v)), { message: 'Invalid date' }),
    registeredBefore: z
      .string()
      .optional()
      .refine((v) => !v || !isNaN(Date.parse(v)), { message: 'Invalid date' }),
  })
  .refine(noMixedPagination, {
    message: 'Cannot combine cursor with page or offset pagination parameters',
  });

export type CreatePatientDto = z.infer<typeof createPatientSchema>;
export type UpdatePatientDto = z.infer<typeof updatePatientSchema>;
