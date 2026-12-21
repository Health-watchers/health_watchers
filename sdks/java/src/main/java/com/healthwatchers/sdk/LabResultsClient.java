package com.healthwatchers.sdk;

import com.google.gson.reflect.TypeToken;
import com.healthwatchers.sdk.model.CreateLabResultRequest;
import com.healthwatchers.sdk.model.LabResult;
import com.healthwatchers.sdk.model.PagedResult;
import java.io.IOException;
import java.lang.reflect.Type;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import okhttp3.HttpUrl;
import okhttp3.Request;

/**
 * Wraps the {@code /lab-results} endpoints. Obtain via {@link HealthWatchersClient#labResults()}.
 */
public class LabResultsClient {

  private static final Type LAB_RESULT_LIST_TYPE =
      new TypeToken<List<LabResult>>() {}.getType();

  private final HealthWatchersClient client;

  LabResultsClient(HealthWatchersClient client) {
    this.client = client;
  }

  /** {@code POST /lab-results} — creates a lab order / result record. */
  public LabResult create(CreateLabResultRequest labRequest)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/lab-results")
            .post(client.jsonBody(labRequest))
            .build();
    return client.execute(request, LabResult.class);
  }

  /** {@code GET /lab-results/:id}. */
  public LabResult get(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/lab-results/" + id).get().build();
    return client.execute(request, LabResult.class);
  }

  /** {@code GET /lab-results} — paginated list with optional filters. */
  public PagedResult<LabResult> list(
      String patientId, String status, Boolean isCritical, Integer page, Integer limit)
      throws IOException, HealthWatchersApiException {
    HttpUrl.Builder urlBuilder = client.newUrlBuilder("/lab-results");
    if (patientId != null) urlBuilder.addQueryParameter("patientId", patientId);
    if (status != null) urlBuilder.addQueryParameter("status", status);
    if (isCritical != null) urlBuilder.addQueryParameter("isCritical", String.valueOf(isCritical));
    if (page != null) urlBuilder.addQueryParameter("page", String.valueOf(page));
    if (limit != null) urlBuilder.addQueryParameter("limit", String.valueOf(limit));

    Request request = client.newRequestBuilder(urlBuilder.build()).get().build();
    return client.executePaged(request, LAB_RESULT_LIST_TYPE);
  }

  /** {@code GET /lab-results/critical}. */
  public List<LabResult> listCritical() throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/lab-results/critical").get().build();
    return client.execute(request, LAB_RESULT_LIST_TYPE);
  }

  /** {@code PUT /lab-results/:id/results}. */
  public LabResult submitResults(String id, Map<String, Object> payload)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/lab-results/" + id + "/results")
            .put(client.jsonBody(payload))
            .build();
    return client.execute(request, LabResult.class);
  }

  /** {@code POST /lab-results/:id/acknowledge}. */
  public LabResult acknowledge(String id, String notes)
      throws IOException, HealthWatchersApiException {
    Map<String, Object> body =
        notes != null ? Collections.singletonMap("notes", notes) : Collections.emptyMap();
    Request request =
        client
            .newRequestBuilder("/lab-results/" + id + "/acknowledge")
            .post(client.jsonBody(body))
            .build();
    return client.execute(request, LabResult.class);
  }

  /** {@code POST /lab-results/:id/review}. */
  public LabResult review(String id, String notes)
      throws IOException, HealthWatchersApiException {
    Map<String, Object> body =
        notes != null ? Collections.singletonMap("notes", notes) : Collections.emptyMap();
    Request request =
        client
            .newRequestBuilder("/lab-results/" + id + "/review")
            .post(client.jsonBody(body))
            .build();
    return client.execute(request, LabResult.class);
  }
}
