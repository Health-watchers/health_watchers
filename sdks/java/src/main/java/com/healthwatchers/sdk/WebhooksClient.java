package com.healthwatchers.sdk;

import com.google.gson.reflect.TypeToken;
import com.healthwatchers.sdk.model.CreateWebhookRequest;
import com.healthwatchers.sdk.model.PagedResult;
import com.healthwatchers.sdk.model.Webhook;
import com.healthwatchers.sdk.model.WebhookDelivery;
import java.io.IOException;
import java.lang.reflect.Type;
import java.util.List;
import java.util.Map;
import okhttp3.HttpUrl;
import okhttp3.Request;

/**
 * Wraps the {@code /webhooks} endpoints. Obtain via {@link HealthWatchersClient#webhooks()}.
 */
public class WebhooksClient {

  private static final Type WEBHOOK_LIST_TYPE = new TypeToken<List<Webhook>>() {}.getType();
  private static final Type STRING_LIST_TYPE = new TypeToken<List<String>>() {}.getType();
  private static final Type DELIVERY_LIST_TYPE =
      new TypeToken<List<WebhookDelivery>>() {}.getType();

  private final HealthWatchersClient client;

  WebhooksClient(HealthWatchersClient client) {
    this.client = client;
  }

  /** {@code POST /webhooks} — registers a new outbound webhook subscription. */
  public Webhook create(CreateWebhookRequest webhookRequest)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/webhooks")
            .post(client.jsonBody(webhookRequest))
            .build();
    return client.execute(request, Webhook.class);
  }

  /** {@code GET /webhooks}. */
  public List<Webhook> list() throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/webhooks").get().build();
    return client.execute(request, WEBHOOK_LIST_TYPE);
  }

  /** {@code GET /webhooks/events}. */
  public List<String> listEvents() throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/webhooks/events").get().build();
    return client.execute(request, STRING_LIST_TYPE);
  }

  /** {@code GET /webhooks/:id}. */
  public Webhook get(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/webhooks/" + id).get().build();
    return client.execute(request, Webhook.class);
  }

  /** {@code PATCH /webhooks/:id}. */
  public Webhook update(String id, Map<String, Object> updates)
      throws IOException, HealthWatchersApiException {
    Request request =
        client
            .newRequestBuilder("/webhooks/" + id)
            .patch(client.jsonBody(updates))
            .build();
    return client.execute(request, Webhook.class);
  }

  /** {@code DELETE /webhooks/:id}. */
  public void delete(String id) throws IOException, HealthWatchersApiException {
    Request request = client.newRequestBuilder("/webhooks/" + id).delete().build();
    client.execute(request, Object.class);
  }

  /** {@code GET /webhooks/:id/deliveries}. */
  public PagedResult<WebhookDelivery> listDeliveries(
      String id, Integer page, Integer limit, Boolean success)
      throws IOException, HealthWatchersApiException {
    HttpUrl.Builder urlBuilder = client.newUrlBuilder("/webhooks/" + id + "/deliveries");
    if (page != null) urlBuilder.addQueryParameter("page", String.valueOf(page));
    if (limit != null) urlBuilder.addQueryParameter("limit", String.valueOf(limit));
    if (success != null) urlBuilder.addQueryParameter("success", String.valueOf(success));

    Request request = client.newRequestBuilder(urlBuilder.build()).get().build();
    return client.executePaged(request, DELIVERY_LIST_TYPE);
  }
}
