# Security Guidelines & Threat Model

> **Document scope (per [ADR-022](./adr/ADR-022-documentation-architecture.md)):** This document is the canonical engineering reference for the **threat model, security guidelines, and incident response procedures**. For vulnerability reporting, disclosure SLAs, and supported versions, see the root [`SECURITY.md`](../SECURITY.md).

## Table of Contents

- [Threat Model](#threat-model)
- [Security Guidelines](#security-guidelines)
- [Incident Response](#incident-response)
- [Vulnerability Reporting](#vulnerability-reporting)
- [Security Checklist](#security-checklist)

## Threat Model

> The full STRIDE threat model for PHI and payment flows, with per-boundary risk ratings, is in [`security/THREAT_MODEL.md`](security/THREAT_MODEL.md).

### Assets

1. **Patient Health Information (PHI)**
   - Medical records, diagnoses, medications
   - Lab results, vital signs
   - Personally Identifiable Information (PII)

2. **Payment Information**
   - Stellar blockchain transactions
   - Billing records
   - Insurance details

3. **User Credentials**
   - Login credentials
   - API keys
   - JWT tokens

4. **Infrastructure**
   - Database servers
   - Application servers
   - Message queues

### Risk Register

| Threat | Likelihood | Impact | Residual Risk | Primary Control |
|--------|-----------|--------|---------------|-----------------|
| PHI data breach via API | Medium | Critical | Low | Field-level AES-256-GCM encryption + RBAC |
| Credential theft | Medium | High | Low | MFA enforcement + JWT short expiry |
| NoSQL injection | Low | Critical | Very Low | `express-mongo-sanitize` + Joi validation |
| Insider threat (staff access to PHI) | Low | High | Low | Clinic-scoped RBAC + audit logging |
| Stolen Stellar keypair | Low | Critical | Very Low | HSM-backed encrypted keypairs + multi-sig |
| API key exfiltration | Medium | High | Low | Short-lived keys + scope restriction |
| DDoS | Medium | Medium | Low | Rate limiting + AWS Shield |
| Ransomware | Very Low | Critical | Low | Encrypted backups + DR plan |
| Dependency supply chain attack | Medium | High | Medium | npm audit + Snyk + Dependabot |
| JWT secret compromise | Very Low | Critical | Very Low | Quarterly rotation + AWS Secrets Manager |

### Threats

#### Data Breaches

**Risk:** Unauthorized access to PHI/PII

**Mitigation:**
- End-to-end encryption for sensitive data
- Database-level encryption at rest
- TLS 1.3 for data in transit
- Network segmentation with VPCs
- Access controls (RBAC)
- Audit logging of all data access

**Detection:**
- Monitor failed authentication attempts
- Alert on unusual data access patterns
- Database activity monitoring (DAM)

#### Credential Compromise

**Risk:** Attacker gains access via stolen credentials

**Mitigation:**
- Enforce MFA (TOTP/U2F)
- Rate limiting on login endpoints
- Password complexity requirements
- Automatic session expiration
- Rotate service credentials regularly
- Secrets management (AWS Secrets Manager)
- Account lockout after repeated failed attempts

**Detection:**
- Alert on failed login spikes
- Monitor geographic anomalies
- Track privilege escalation attempts

**Password Complexity Requirements**

Enforced server-side (`apps/api/src/modules/auth/auth.validation.ts`, `passwordSchema`) on registration, password reset, and change-password, and mirrored in the web client UI:

- Minimum 8 characters
- At least one uppercase letter (A-Z)
- At least one lowercase letter (a-z)
- At least one digit (0-9)
- At least one special character (non-alphanumeric)
- Must not match a list of common/breached passwords

**Account Lockout**

Enforced server-side in `apps/api/src/modules/auth/auth.controller.ts`:

- After 5 consecutive failed login attempts (`failedLoginAttempts`), the account is locked for 15 minutes (`lockedUntil`).
- The same threshold and duration apply separately to failed MFA challenge attempts (`failedMfaAttempts`).
- While locked, login/MFA-challenge requests return `423 Locked` with a `Retry-After` header.
- A `SUPER_ADMIN` can manually unlock an account via `POST /auth/unlock`, which resets the failed-attempt counter.
- The account holder receives an email notification when their account is locked.
- Successful authentication resets the failed-attempt counters.

#### Injection Attacks

**Risk:** NoSQL/SQL injection, command injection

**Mitigation:**
- Input validation with Joi/Zod
- Parameterized queries (no string concatenation)
- ORM layer (Mongoose)
- Content Security Policy (CSP) headers
- HTML escaping in templates

**Detection:**
- WAF rules
- SIEM alerts for injection patterns
- Regular security testing

#### API Security

**Risk:** Unauthorized API access, data exfiltration

**Mitigation:**
- API key rotation
- Rate limiting per user/IP
- JWT token expiration
- CSRF protection (double-submit cookies)
- API versioning
- Whitelist allowed origins (CORS)

**Detection:**
- Monitor API usage anomalies
- Track failed auth attempts
- Alert on bulk data exports

#### Infrastructure Compromise

**Risk:** Attacker gains server access

**Mitigation:**
- Keep systems patched (automated updates)
- Network firewalls and security groups
- Disable unnecessary ports/services
- SSH key-based auth (no passwords)
- Run with least privilege (non-root)
- Security hardening (CIS benchmarks)

**Detection:**
- Failed SSH login monitoring
- Unauthorized port access alerts
- File integrity monitoring

#### Denial of Service (DoS)

**Risk:** Service unavailability

**Mitigation:**
- Rate limiting
- DDoS protection (AWS Shield/CloudFlare)
- Auto-scaling
- Database connection pooling
- API throttling
- Request validation

**Detection:**
- Traffic anomaly detection
- Alert on spike in error rates
- Monitor CPU/memory usage

### Data Classification

| Level | Examples | Protection |
|-------|----------|-----------|
| Public | API documentation, status pages | No encryption |
| Internal | Logs, config files | Encryption at rest |
| Confidential | Patient records, payments | End-to-end encryption |
| Restricted | Master keys, DB credentials | Hardware security module (HSM) |

## Security Guidelines

### Authentication

#### Multi-Factor Authentication (MFA)

**Enforce for:**
- All administrative accounts
- Healthcare provider accounts
- Clinic admin accounts

**Supported Methods:**
- Time-based One-Time Password (TOTP) - Authenticator app
- U2F Security Keys
- SMS (fallback only)

**Implementation:**
```typescript
// Enable MFA for user
await mfaService.enableMFA(userId, {
  method: 'totp',
  backupCodes: generateBackupCodes()
});

// Verify MFA during login
const mfaValid = await mfaService.verify(userId, otpCode);
```

#### Session Management

**Token Lifetime:**
- Access Token: 1 hour
- Refresh Token: 7 days
- Session: 30 minutes of inactivity

**Token Rotation:**
```typescript
// Rotate on each refresh
const newTokens = await tokenService.refresh(refreshToken);
// Old refresh token invalidated
```

### Authorization

#### Role-Based Access Control (RBAC)

**Roles:**
- `admin` - System administration
- `clinic_admin` - Clinic management
- `provider` - Healthcare provider
- `staff` - Clinical staff
- `patient` - Patient portal access

**Implementation:**
```typescript
// Check authorization
app.use(requireRole(['provider', 'clinic_admin']));

// Fine-grained permissions
async function canAccessPatient(userId: string, patientId: string) {
  const provider = await getProvider(userId);
  return provider.clinicId === patient.clinicId;
}
```

### Data Encryption

#### Encryption at Rest

**Database:**
- MongoDB encryption at rest enabled
- Field-level AES-256-GCM encryption for PHI, independent of the database's own encryption at rest
- Key rotation supported via versioned keys (see below)

**Backups:**
- Encrypted with separate key
- Stored in secure S3 bucket
- Key in AWS Secrets Manager

**Field-level encryption (`apps/api/src/lib/encrypt.ts`):**

`encrypt()`/`decrypt()` implement AES-256-GCM with a versioned key prefix (`v<n>:iv:ciphertext:tag`) so old ciphertext keeps decrypting after a key rotation. The active key comes from `FIELD_ENCRYPTION_KEY` (32-byte/64-char hex) with `FIELD_ENCRYPTION_KEY_VERSION`; prior key versions are kept available via `FIELD_ENCRYPTION_KEY_V<n>` for as long as data encrypted under them may still need to be read.

```typescript
import { encrypt, decrypt } from '@api/lib/encrypt';

// Encrypt a PHI field before storage
patient.contactNumber = encrypt(rawContactNumber);
await patient.save();

// Decrypt when read back
const rawContactNumber = decrypt(patient.contactNumber);
```

Currently applied to (`apps/api/src/modules/patients/models/patient.model.ts`, `PHI_FIELDS` / `INSURANCE_PHI_FIELDS`): `contactNumber`, `address`, `dateOfBirth`, `insurance.policyNumber`, `insurance.groupNumber` — encrypted/decrypted transparently via Mongoose hooks. Also used for the MFA TOTP secret (`user.mfaSecret`) in the auth module.

`firstName`/`lastName` and encounter diagnosis fields are not currently in this list — they are used in patient search (`searchName` index) and diagnosis-code filtering (aggregation pipelines), so encrypting them requires a separate, dedicated change (e.g. blind-index/tokenization for searchable PHI) rather than the direct field-swap used above.

Performance of the encryption path is covered by `apps/api/src/lib/encrypt.perf.test.ts`.

#### Encryption in Transit

**HTTPS/TLS:**
- TLS 1.3 minimum
- Strong cipher suites only
- Certificate pinning for mobile apps

**Stellar Transactions:**
- All signed before transmission
- Keypair encrypted in HSM
- Multi-sig transactions for large payments

**Configuration:**
```typescript
// Enforce HTTPS
app.use(helmet.hsts({
  maxAge: 31536000,
  includeSubDomains: true,
  preload: true
}));
```

### Content Security Policy (CSP)

The Next.js app (`apps/web`) ships a strict, nonce-based CSP. The policy is defined in `apps/web/next.config.js` and applied to every response via the `Content-Security-Policy` header.

#### Directives

| Directive | Value | Notes |
|-----------|-------|-------|
| `default-src` | `'self'` | Fallback for all fetch directives |
| `script-src` | `'self' 'nonce-<nonce>' 'strict-dynamic'` | No `unsafe-inline`, no `unsafe-eval` |
| `style-src` | `'self' 'nonce-<nonce>'` | No `unsafe-inline` |
| `img-src` | `'self' data: https:` | Allows data URIs and HTTPS images |
| `font-src` | `'self'` | Self-hosted fonts only |
| `connect-src` | `'self'` + configured API origin | API calls only to known origins |
| `object-src` | `'none'` | Blocks plugins (Flash, Java, etc.) |
| `base-uri` | `'self'` | Prevents `<base>` tag hijacking |
| `frame-ancestors` | `'none'` | Blocks clickjacking / framing |
| `form-action` | `'self'` | Forms may only submit to same origin |
| `report-uri` | `/api/csp-report` | Collects violations via `csp-report.controller.ts` |

#### Nonces

A fresh, cryptographically random nonce is generated per request (in `middleware.ts`) and injected into both the `Content-Security-Policy` header and the `x-nonce` request header. Next.js reads the nonce from the header and attaches it to the framework's own inline scripts automatically.

- **Never** add `'unsafe-inline'` or `'unsafe-eval'` to `script-src`/`style-src`. If a third-party library requires `eval`, replace it or isolate it in a sandboxed iframe.
- `'strict-dynamic'` allows scripts loaded by an already-trusted (nonce-bearing) script to execute without their own nonce. This is what lets Next.js load its chunked bundles.

#### Adding inline scripts with a nonce

Any inline `<script>` or `<style>` you add must carry the per-request nonce. In a Server Component, read it from the headers:

```tsx
// app/example/page.tsx (Server Component)
import { headers } from 'next/headers';

export default function Page() {
  const nonce = headers().get('x-nonce') ?? undefined;

  return (
    <>
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: '/* trusted code */' }} />
      <style nonce={nonce}>{`/* trusted styles */`}</style>
    </>
  );
}
```

Guidance:

- Prefer external modules or Server Components over inline scripts whenever possible.
- Never interpolate untrusted/user-supplied data into an inline script, even with a nonce — the nonce authorizes the script, it does not sanitize its contents.
- If you add a new third-party origin (analytics, fonts, CDN), add it to the relevant directive in `next.config.js` and document the reason in the PR.

#### Violation reporting

CSP violations are POSTed to `/api/csp-report`, handled by `csp-report.controller.ts`. The controller validates the payload, logs it (without PHI), and forwards it to the security monitoring pipeline. Use these reports to catch policy regressions before tightening enforcement.

#### Testing & validation

- **Chrome CSP Evaluator:** paste the production `Content-Security-Policy` header value into the [CSP Evaluator](https://csp-evaluator.withgoogle.com/) and confirm there are no `unsafe-inline`/`unsafe-eval` findings.
- **E2E test:** `e2e/security-headers.spec.ts` asserts the CSP header is present, contains a nonce, and does not contain `unsafe-inline` or `unsafe-eval`.
- **Manual check:** load the app, open DevTools → Console, and confirm there are no CSP violation errors. Check the Network tab for the `Content-Security-Policy` response header.

### API Security

#### Input Validation

```typescript
// Validate all inputs
const patientSchema = Joi.object({
  firstName: Joi.string().max(100).required(),
  lastName: Joi.string().max(100).required(),
  dateOfBirth: Joi.date().required(),
  email: Joi.string().email().required()
});

// Apply validation middleware
app.post('/patients', validate(patientSchema), createPatient);
```

#### Output Encoding

```typescript
// Escape HTML in responses
res.json({
  data: sanitizeOutput(patient)
});

// Content-Type header
res.setHeader('Content-Type', 'application/json');
```

#### CORS Policy

```typescript
// Strict CORS configuration
const corsOptions = {
  origin: process.env.ALLOWED_ORIGINS?.split(','),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
};

app.use(cors(corsOptions));
```

### Secrets Management

#### Environment Variables

**Never commit secrets:**
```bash
# .gitignore
.env
.env.local
.env.*.local
*.pem
*.key
```

**Use AWS Secrets Manager:**
```typescript
const secretsClient = new AWS.SecretsManager();

const secret = await secretsClient.getSecretValue({
  SecretId: 'health-watchers/prod/db-password'
}).promise();
```

#### Key Rotation

- **JWT Secrets:** Quarterly
- **Database Credentials:** Monthly
- **API Keys:** Quarterly
- **Stellar Keypairs:** On each transaction type change

**Automated Rotation:**
```bash
# Kubernetes CronJob
apiVersion: batch/v1
kind: CronJob
metadata:
  name: key-rotation
spec:
  schedule: "0 2 1 * *"  # Monthly
  jobTemplate:
    spec:
      template:
        spec:
          containers:
          - name: rotate-keys
            image: health-watchers-api:latest
            command: ["npm", "run", "rotate-secrets"]
```

### Audit Logging

#### What to Log

- User authentication (success/failure)
- Authorization checks (granted/denied)
- Data access (view, modify, delete)
- Configuration changes
- Administrative actions
- API usage anomalies

#### Implementation

```typescript
// Log all mutations
app.post('/patients/:id', async (req, res) => {
  await auditLog.create({
    userId: req.user.id,
    action: 'PATIENT_UPDATE',
    resourceId: req.params.id,
    changes: req.body,
    timestamp: new Date(),
    ipAddress: req.ip,
    userAgent: req.get('user-agent')
  });
});
```

#### Retention Policy

- Live logs: 30 days in application
- Archived logs: 7 years in S3 (HIPAA requirement)
- Log aggregation: AWS CloudWatch / ELK

## Incident Response

### Incident Classification

| Level | Examples | Response Time |
|-------|----------|---|
| Critical | Data breach, ransomware | 1 hour |
| High | System compromise, DoS attack | 4 hours |
| Medium | Unauthorized access attempt | 1 day |
| Low | Security misconfiguration | 1 week |

### Response Procedures

#### 1. Detection & Assessment

```
├── Alert received
├── Verify authenticity
├── Assess scope
├── Determine classification
└── Notify stakeholders
```

**Notification Chain:**
1. Security team
2. DevOps/Infrastructure
3. Executive leadership
4. Legal & Compliance (if data breach)

#### 2. Containment

**Short-term:**
- Isolate affected systems
- Revoke compromised credentials
- Block malicious IPs
- Preserve evidence

**Code:**
```bash
# Revoke all active sessions
db.sessions.deleteMany({ userId: suspectedUserId });

# Rotate credentials
npm run rotate-credentials

# Check integrity
npm run verify-signatures
```

#### 3. Investigation

- Review audit logs
- Analyze forensics
- Determine root cause
- Identify affected data

**Questions:**
- When did the incident start?
- How did the attacker gain access?
- What systems were compromised?
- What data was accessed?

#### 4. Recovery

- Apply patches
- Restore from clean backups
- Verify system integrity
- Re-enable access

#### 5. Post-Incident

- Root cause analysis
- Implement preventive controls
- Update security policies
- Communicate findings

### Incident Notification

**For Data Breaches (HIPAA):**
- Notify affected individuals within 60 days
- Notify HHS if >= 500 residents
- Document notification process
- Preserve evidence for investigation

**Template:**
```
Subject: Important Security Notice

Dear [Patient],

We discovered that [DESCRIPTION] on [DATE].

What happened:
[DETAILS]

What information was involved:
[DATA TYPES]

What we're doing:
[REMEDIATION STEPS]

What you should do:
[RECOMMENDED ACTIONS]

Resources:
[LINKS TO CREDIT MONITORING, ETC]
```

## Vulnerability Reporting

Vulnerability reporting, response timelines, and the responsible disclosure policy are defined in the root [`SECURITY.md`](../SECURITY.md).

## Security Checklist

### Pre-Deployment

- [ ] Dependencies vulnerability scan (`npm audit`)
- [ ] SAST scan (SonarCloud)
- [ ] DAST scan (OWASP ZAP)
- [ ] Code review completed
- [ ] Security tests passing
- [ ] Secrets not in code
- [ ] Encryption enabled
- [ ] MFA enforced for admins

### Infrastructure

- [ ] TLS 1.3 enabled
- [ ] Security groups configured
- [ ] WAF rules deployed
- [ ] DDoS protection enabled
- [ ] Backup encryption verified
- [ ] Monitoring alerts set
- [ ] Logging enabled
- [ ] SSH key rotation scheduled

### Application

- [ ] Rate limiting enforced
- [ ] Input validation enabled
- [ ] Output encoding applied
- [ ] CSRF protection active
- [ ] CSP headers set (nonce-based, no `unsafe-inline`/`unsafe-eval`)
- [ ] CSP violations reporting to `/api/csp-report` verified
- [ ] Session timeout configured
- [ ] Password policy enforced
- [ ] Audit logging working

### Compliance

- [ ] HIPAA compliance verified
- [ ] Data retention policies enforced
- [ ] Privacy policy up to date
- [ ] Business Associate Agreements (BAA) signed
- [ ] Security audit scheduled
- [ ] Incident response plan documented
- [ ] Penetration testing completed
- [ ] Vulnerability management process active

## Resources

- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- [HIPAA Security Rule](https://www.hhs.gov/hipaa/for-professionals/security/index.html)
- [AWS Security Best Practices](https://aws.amazon.com/security/best-practices/)
- [CIS Controls](https://www.cisecurity.org/cis-controls/)
- [NIST Cybersecurity Framework](https://www.nist.gov/cyberframework)

## Contact

- **Security Team:** security@healthwatchers.com
- **DevOps:** devops@healthwatchers.com
- **Compliance:** compliance@healthwatchers.com
