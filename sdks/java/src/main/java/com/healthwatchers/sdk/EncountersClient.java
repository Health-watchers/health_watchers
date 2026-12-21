package com.healthwatchers.sdk;

import com.google.gson.reflect.TypeToken;
import com.healthwatchers.sdk.model.CreateEncounterRequest;
import com.healthwatchers.sdk.model.Encounter;
import com.healthwatchers.sdk.model.PagedResult;
import java.io.IOException;
import java.lang.reflect.Type;
import java.util.List;
import java.util.Map;
import okhttp3.HttpUrl;
import okhttp3.Request;

/**
 * Wraps the {@code /encounters} endpoints. Obtain via {@link HealthWatchersClient#encounters()}.
 */
public class EncountersClient {

  private static final Type ENCOUNTER_LIST_TYPE =
      new TypeToken<List<Encounter>>() {}.getType();

  private final HealthWatchersClient client;

  EncountersClient(HealthWatchersClient client) {
    this.client = client;
  }

  /** {@code POST /encounters} — creates a clinical encounter. */
  public Encounter create(CreateEncounterRequest encounterRequest)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/encounters")
            .post(client.jsonBody(encounterRequest))
            .build();
    return client.execute(request, Encounter.class);
  }

  /** {@code GET /encounters/:id}. */
  public Encounter get(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/encounters/" + id).get().build();
    return client.execute(request, Encounter.class);
  }

  /** {@code GET /encounters} — paginated list with optional filters. */
  public PagedResult<Encounter> list(
      String patientId, String doctorId, String status, Integer page, Integer limit)
      throws IOException, HealthWatchersApiException {
    HttpUrl.Builder urlBuilder = client.newUrlBuilder("/encounters");
    if (patientId != null) urlBuilder.addQueryParameter("patientId", patientId);
    if (doctorId != null) urlBuilder.addQueryParameter("doctorId", doctorId);
    if (status != null) urlBuilder.addQueryParameter("status", status);
    if (page != null) urlBuilder.addQueryParameter("page", String.valueOf(page));
    if (limit != null) urlBuilder.addQueryParameter("limit", String.valueOf(limit));

    Request request = client.newRequestBuilder(urlBuilder.build()).get().build();
    return client.executePaged(request, ENCOUNTER_LIST_TYPE);
  }

  /** {@code GET /encounters/patient/:patientId}. */
  public List<Encounter> listByPatient(String patientId)
      throws IOException, HealthWatchersApiException {
    Request request =
        client.newRequestBuilder("/encounters/patient/" + patientId).get().build();
    return client.execute(request, ENCOUNTER_LIST_TYPE);
  }

  /** {@code PATCH /encounters/:id}. */
  public Encounter update(String id, Map<String, Object> updates)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/encounters/" + id)
            .patch(client.jsonBody(updates))
            .build();
    return client.execute(request, Encounter.class);
  }

  /** {@code DELETE /encounters/:id}. */
  public void delete(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/encounters/" + id).delete().build();
    client.execute(request, Object.class);
  }
}
