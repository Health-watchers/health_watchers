package com.healthwatchers.sdk;

import com.google.gson.reflect.TypeToken;
import com.healthwatchers.sdk.model.DocumentRecord;
import com.healthwatchers.sdk.model.PagedResult;
import java.io.IOException;
import java.lang.reflect.Type;
import java.util.List;
import java.util.Map;
import okhttp3.HttpUrl;
import okhttp3.Request;

/**
 * Wraps the {@code /documents} endpoints. Obtain via {@link HealthWatchersClient#documents()}.
 */
public class DocumentsClient {

  private static final Type DOCUMENT_LIST_TYPE =
      new TypeToken<List<DocumentRecord>>() {}.getType();
  private static final Type MAP_TYPE = new TypeToken<Map<String, Object>>() {}.getType();
  private static final Type MAP_LIST_TYPE =
      new TypeToken<List<Map<String, Object>>>() {}.getType();

  private final HealthWatchersClient client;

  DocumentsClient(HealthWatchersClient client) {
    this.client = client;
  }

  /** {@code GET /documents} — paginated list with optional filters. */
  public PagedResult<DocumentRecord> list(
      String patientId, String encounterId, String category, Integer page, Integer limit)
      throws IOException, HealthWatchersApiException {
    HttpUrl.Builder urlBuilder = client.newUrlBuilder("/documents");
    if (patientId != null) urlBuilder.addQueryParameter("patientId", patientId);
    if (encounterId != null) urlBuilder.addQueryParameter("encounterId", encounterId);
    if (category != null) urlBuilder.addQueryParameter("category", category);
    if (page != null) urlBuilder.addQueryParameter("page", String.valueOf(page));
    if (limit != null) urlBuilder.addQueryParameter("limit", String.valueOf(limit));

    Request request = client.newRequestBuilder(urlBuilder.build()).get().build();
    return client.executePaged(request, DOCUMENT_LIST_TYPE);
  }

  /** {@code GET /documents/:id}. */
  public DocumentRecord get(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/documents/" + id).get().build();
    return client.execute(request, DocumentRecord.class);
  }

  /** {@code GET /documents/:id/download}. */
  public Map<String, Object> getDownloadInfo(String id)
      throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/documents/" + id + "/download").get().build();
    return client.execute(request, MAP_TYPE);
  }

  /** {@code GET /documents/:id/versions}. */
  public List<Map<String, Object>> listVersions(String id)
      throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/documents/" + id + "/versions").get().build();
    return client.execute(request, MAP_LIST_TYPE);
  }

  /** {@code PATCH /documents/:id}. */
  public DocumentRecord update(String id, Map<String, Object> updates)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/documents/" + id)
            .patch(client.jsonBody(updates))
            .build();
    return client.execute(request, DocumentRecord.class);
  }

  /** {@code DELETE /documents/:id}. */
  public void delete(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/documents/" + id).delete().build();
    client.execute(request, Object.class);
  }
}
