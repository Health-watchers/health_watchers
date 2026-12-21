package com.healthwatchers.sdk.model;

import java.util.List;

/** Request body for {@code POST /webhooks}. */
public class CreateWebhookRequest {
  public String url;
  public List<String> events;
  public String description;
  public String secret;

  public CreateWebhookRequest() {}

  public CreateWebhookRequest(String url, List<String> events) {
    this.url = url;
    this.events = events;
  }
}
