---
title: Telehealth
description: "Video visit sessions with start/join/end, captions, bandwidth adaptation, consented recording, transcripts, in-session chat, and archiving."
---

# Telehealth

Video visit sessions with start/join/end, captions, bandwidth adaptation, consented recording, transcripts, in-session chat, and archiving.

| | |
|---|---|
| **Base path** | `/api/v1/telehealth` |
| **Source** | [`apps/api/src/modules/telehealth/telehealth.controller.ts`](https://github.com/Health-watchers/health_watchers/blob/main/apps/api/src/modules/telehealth/telehealth.controller.ts) |

## Data model

- TelehealthSession, TelehealthRecording, TelehealthTranscript, TelehealthChatMessage (`models/`)

## Key endpoints

| Method | Path | Roles |
|--------|------|-------|
| `POST` | `/api/v1/telehealth/sessions` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/sessions` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/sessions/:id` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/start` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/join` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/end` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/cancel` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `PATCH` | `/api/v1/telehealth/sessions/:id/captions` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `PATCH` | `/api/v1/telehealth/sessions/:id/bandwidth` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/recording/init` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/recording/consent` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/recording/start` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/recording/stop` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/sessions/:id/recording` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/transcript` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/sessions/:id/transcript` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/sessions/:id/chat` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/chat` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `POST` | `/api/v1/telehealth/sessions/:id/archive` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/sessions/:id/archive` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |
| `GET` | `/api/v1/telehealth/archive` | `SUPER_ADMIN`, `CLINIC_ADMIN`, `ADMIN`, `DOCTOR`, `NURSE` |

## Meeting links and participant access

Meeting URLs are only issued to participants who are currently active on the session. Before a meeting link is generated or returned, the API verifies that the requesting user is an active participant of the session and belongs to the same clinic (tenant) as the session.

- **Expired participants** — participants whose invitation or access window has expired are denied meeting-link generation and reuse. Requests return `403` and no URL is returned.
- **Removed participants** — participants who have been removed from the session are denied meeting-link generation and reuse, even if a previously issued URL has not yet reached its expiry time.
- **Revocation and rotation** — when a participant expires or is removed, any meeting link previously issued to that participant is revoked. Re-adding a participant or extending access issues a freshly rotated link; old links are not revalidated.
- **Tenant isolation** — meeting links are scoped to the session's clinic. A participant from another clinic, or a caller who is not a participant of the session, is denied regardless of role, and the denial does not reveal whether the session exists.
- **Malformed input** — invalid session or participant identifiers are rejected with `400` before any link lookup or generation occurs.

Meeting URLs are treated as sensitive credentials: they are never written to logs, audit payloads, or error responses.

## Roles

Roles referenced by this module: `ADMIN`, `CLINIC_ADMIN`, `DOCTOR`, `NURSE`, `SUPER_ADMIN`.

- **Authenticated** means any signed-in user. Handlers still scope data to the caller's clinic (and to the caller's own records for `PATIENT` users).
- **Public** means the route has no session guard. It is either intentionally public or authenticated by other means, such as a signature, token, or API key.

## Related

- [Appointments](/clinical/appointments)
