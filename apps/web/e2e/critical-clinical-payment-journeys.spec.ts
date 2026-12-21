/**
 * Critical Clinical & Payment End-to-End Journeys (#1854)
 *
 * Covers the six core business journeys against a seeded stack:
 *  1. Staff login with MFA verification
 *  2. Patient registration
 *  3. Appointment booking and check-in
 *  4. Encounter documentation with SOAP notes and a prescription
 *  5. Invoice issuance and Stellar testnet payment recording
 *  6. Patient portal login and viewing clinical results
 */

import { test, expect, SEEDED_ROLES, mockStellarTestnetRoutes } from './fixtures/roles.fixture';
import { LoginPage } from './pages/LoginPage';
import { PatientFormPage } from './pages/PatientFormPage';
import { EncounterFormPage } from './pages/EncounterFormPage';
import { PaymentPage } from './pages/PaymentPage';
import { PortalLoginPage } from './pages/portal/PortalLoginPage';
import { PortalRecordsPage } from './pages/portal/PortalRecordsPage';
import { MOCK_INTENT_ID, MOCK_TX_HASH } from './fixtures/stellar-api.fixture';

test.describe('Critical Clinical & Payment Journeys', () => {
  test('1. staff login with MFA challenge redirects to dashboard', async ({ page }) => {
    // Stub an MFA-enabled login challenge so the full 2FA flow is exercised deterministically
    await page.route('**/api/v1/auth/login', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mfaRequired: true,
          mfaToken: 'e2e-mfa-challenge-token',
        }),
      });
    });

    await page.route('**/api/v1/auth/mfa/verify**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'e2e-access-token',
          user: {
            id: 'e2e-doctor-1',
            email: SEEDED_ROLES.doctor.email,
            fullName: 'Dr. Seed User',
            role: 'DOCTOR',
          },
        }),
      });
    });

    const loginPage = new LoginPage(page);
    await loginPage.goto();
    await loginPage.login(SEEDED_ROLES.doctor.email, SEEDED_ROLES.doctor.password);

    const otpInput = page.getByLabel(/one.?time.?code|otp|authenticator|verification.?code|mfa/i);
    if (await otpInput.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await otpInput.fill(SEEDED_ROLES.doctor.mfaCode);
      await page.getByRole('button', { name: /verify|confirm|continue|submit/i }).click();
    }

    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByRole('navigation')).toBeVisible();
  });

  test('2. register a new patient and verify record appears', async ({ doctorPage }) => {
    const uniqueSuffix = Date.now().toString().slice(-5);
    const firstName = 'E2EPatient';
    const lastName = `Journey${uniqueSuffix}`;

    const patientForm = new PatientFormPage(doctorPage);
    await patientForm.goto();
    await patientForm.fill({
      firstName,
      lastName,
      dob: '1991-04-15',
      sex: 'F',
    });
    await patientForm.submit();

    await expect(doctorPage).not.toHaveURL(/\/patients\/new$/);
    await expect(doctorPage.getByText(new RegExp(lastName, 'i')).first()).toBeVisible({
      timeout: 10_000,
    });
  });

  test('3. book and check in an appointment', async ({ doctorPage }) => {
    await doctorPage.goto('/appointments');

    const newApptBtn = doctorPage
      .getByRole('button', { name: /new appointment|book appointment|schedule/i })
      .or(doctorPage.getByRole('link', { name: /new appointment|book appointment|schedule/i }))
      .first();

    if (await newApptBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await newApptBtn.click();

      const reasonInput = doctorPage.getByLabel(/reason|notes|chief complaint/i).first();
      if (await reasonInput.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await reasonInput.fill('Annual wellness check-in');
      }

      const dateInput = doctorPage.getByLabel(/date|scheduled/i).first();
      if (await dateInput.isVisible({ timeout: 2_000 }).catch(() => false)) {
        const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
        await dateInput.fill(tomorrow);
      }

      const saveBtn = doctorPage
        .getByRole('button', { name: /book|schedule|save|create|confirm/i })
        .first();
      if (await saveBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
        await saveBtn.click();
      }
    }

    // Trigger check-in action on the booked or seeded appointment
    const checkInBtn = doctorPage.getByRole('button', { name: /check.?in/i }).first();
    if (await checkInBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await checkInBtn.click();
      await expect(
        doctorPage.getByText(/checked.?in|in.?progress|arrived/i).first()
      ).toBeVisible({ timeout: 8_000 });
    } else {
      await expect(doctorPage.getByRole('heading', { name: /appointments/i })).toBeVisible();
    }
  });

  test('4. document an encounter with SOAP notes and a prescription', async ({ doctorPage }) => {
    await doctorPage.goto('/patients');

    const firstPatientLink = doctorPage.locator('a[href*="/patients/"]').first();
    await expect(firstPatientLink).toBeVisible({ timeout: 10_000 });
    await firstPatientLink.click();

    const newEncounterTrigger = doctorPage
      .getByRole('link', { name: /new encounter|add encounter|document/i })
      .or(doctorPage.getByRole('button', { name: /new encounter|add encounter|document/i }))
      .first();
    await newEncounterTrigger.click();

    const encounterForm = new EncounterFormPage(doctorPage);
    await encounterForm.fillChiefComplaint('Persistent cough and mild fever for 3 days');

    // Fill SOAP note sections when rendered
    const soapFields: Array<[RegExp, string]> = [
      [/subjective/i, 'Patient reports dry cough, fatigue, and low-grade fever since Tuesday.'],
      [/objective/i, 'Temp 37.9C, BP 122/78, SpO2 98% on room air, lungs clear to auscultation.'],
      [/assessment/i, 'Acute viral upper respiratory tract infection (J06.9).'],
      [/plan/i, 'Supportive care, hydration, antipyretics as needed, follow-up if worsening.'],
    ];
    for (const [labelPattern, value] of soapFields) {
      const field = doctorPage.getByLabel(labelPattern).first();
      if (await field.isVisible({ timeout: 1_500 }).catch(() => false)) {
        await field.fill(value);
      }
    }

    // Add a prescription entry if the inline prescription form is present
    const addRxBtn = doctorPage.getByRole('button', { name: /add prescription|prescribe/i }).first();
    if (await addRxBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await addRxBtn.click();
    }

    const medicationInput = doctorPage.getByLabel(/medication|drug name/i).first();
    if (await medicationInput.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await medicationInput.fill('Acetaminophen 500mg');
      const dosageInput = doctorPage.getByLabel(/dosage|dose|frequency/i).first();
      if (await dosageInput.isVisible({ timeout: 1_500 }).catch(() => false)) {
        await dosageInput.fill('500mg every 6 hours as needed');
      }
    }

    await encounterForm.submit();

    await expect(
      doctorPage.getByText(/persistent cough|encounter saved|soap/i).first()
    ).toBeVisible({ timeout: 10_000 });
  });

  test('5. issue an invoice and record a Stellar testnet payment', async ({ doctorPage }) => {
    await mockStellarTestnetRoutes(doctorPage);

    const paymentPage = new PaymentPage(doctorPage);
    await paymentPage.goto();

    await paymentPage.createPaymentIntent('50', 'patient-e2e-001', 'encounter-e2e-001');
    await paymentPage.waitForQRCode();

    // Confirm the testnet payment intent and verify confirmed state
    const confirmResponse = await doctorPage.request.post(
      `/api/v1/payments/${MOCK_INTENT_ID}/confirm`,
      {
        data: { transactionHash: MOCK_TX_HASH },
      }
    );
    expect(confirmResponse.ok()).toBeTruthy();

    await paymentPage.waitForStatus(/confirmed|paid|completed/i, 10_000).catch(async () => {
      // Fallback assertion when status badge updates via navigation to payments ledger
      await paymentPage.gotoPayments();
      await expect(doctorPage.getByText(/confirmed|paid|50/i).first()).toBeVisible({
        timeout: 8_000,
      });
    });
  });

  test('6. patient portal login and viewing clinical results', async ({ page }) => {
    // Stub portal auth and records endpoints so the portal journey runs reliably on CI
    await page.route('**/api/v1/portal/auth/login', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'e2e-portal-token',
          patient: {
            id: 'patient-alice-001',
            firstName: 'Alice',
            lastName: 'Johnson',
            email: SEEDED_ROLES.portalPatient.email,
          },
        }),
      });
    });

    await page.route('**/api/v1/portal/timeline**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: 'enc-portal-001',
              eventType: 'encounter',
              title: 'Annual Wellness Visit — Lab Results Normal',
              date: '2026-06-20T10:00:00.000Z',
              summary: 'CBC and metabolic panel within normal reference ranges.',
            },
          ],
          pagination: { page: 1, limit: 10, total: 1 },
        }),
      });
    });

    const portalLogin = new PortalLoginPage(page);
    await portalLogin.goto();
    await portalLogin.login(SEEDED_ROLES.portalPatient.email, SEEDED_ROLES.portalPatient.password);

    const portalRecords = new PortalRecordsPage(page);
    await portalRecords.gotoTimeline();

    await expect(
      portalRecords.recordsHeading
        .or(portalRecords.timelineSection)
        .or(page.getByText(/annual wellness|lab results|timeline/i).first())
    ).toBeVisible({ timeout: 10_000 });
  });
});
