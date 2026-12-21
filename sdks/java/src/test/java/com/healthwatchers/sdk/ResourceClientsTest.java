package com.healthwatchers.sdk;

import com.healthwatchers.sdk.model.CreateEncounterRequest;
import com.healthwatchers.sdk.model.CreateLabResultRequest;
import com.healthwatchers.sdk.model.CreateWebhookRequest;
import java.util.Collections;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

/** Smoke tests for extended Java SDK resource clients and request models (#1838). */
class ResourceClientsTest {

  @Test
  void exposesAllPrioritisedResourceClients() {
    HealthWatchersClient client =
        HealthWatchersClient.withApiKey("https://api.healthwatchers.com/api/v1", "hw_test_key");

    assertNotNull(client.patients());
    assertNotNull(client.appointments());
    assertNotNull(client.payments());
    assertNotNull(client.encounters());
    assertNotNull(client.labResults());
    assertNotNull(client.documents());
    assertNotNull(client.webhooks());
  }

  @Test
  void constructsTypedRequestModels() {
    CreateEncounterRequest encounterReq = new CreateEncounterRequest("pat-1", "Headache");
    assertEquals("pat-1", encounterReq.patientId);
    assertEquals("Headache", encounterReq.chiefComplaint);

    CreateLabResultRequest labReq = new CreateLabResultRequest("pat-1", "CBC");
    assertEquals("pat-1", labReq.patientId);
    assertEquals("CBC", labReq.testName);

    CreateWebhookRequest webhookReq =
        new CreateWebhookRequest(
            "https://integrator.example/hook", Collections.singletonList("encounter.created"));
    assertEquals("https://integrator.example/hook", webhookReq.url);
    assertEquals(1, webhookReq.events.size());
  }
}
