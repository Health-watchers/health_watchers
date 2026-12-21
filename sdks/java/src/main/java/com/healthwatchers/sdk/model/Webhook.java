package com.healthwatchers.sdk.model;

import java.util.List;

/** Outbound webhook subscription returned by {@code /webhooks}. */
public class Webhook {
  public String id;
  public String clinicId;
  public String url;
  public List<String> events;
  public String description;
  public Boolean isActive;
  public String secret;
  public String createdAt;
  public String updatedAt;

  @Override
  public String toString() {
    return "Webhook{id=" + id + ", url=" + url + ", isActive=" + isActive + "}";
  }
}
