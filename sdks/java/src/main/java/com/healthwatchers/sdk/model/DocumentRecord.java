package com.healthwatchers.sdk.model;

import java.util.List;

/** Clinical document metadata returned by {@code /documents}. */
public class DocumentRecord {
  public String id;
  public String patientId;
  public String encounterId;
  public String clinicId;
  public String title;
  public String fileName;
  public String mimeType;
  public Long sizeBytes;
  public String category;
  public List<String> tags;
  public String description;
  public Integer version;
  public String uploadedBy;
  public String createdAt;
  public String updatedAt;

  @Override
  public String toString() {
    return "DocumentRecord{id=" + id + ", title=" + title + ", fileName=" + fileName + "}";
  }
}
