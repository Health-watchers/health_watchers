package com.healthwatchers.sdk.model;

import java.util.List;
import java.util.Map;

/** Clinical encounter record returned by {@code /encounters}. */
public class Encounter {
  public String id;
  public String patientId;
  public String doctorId;
  public String clinicId;
  public String chiefComplaint;
  public List<String> symptoms;
  public String diagnosis;
  public List<String> icd10Codes;
  public String treatmentPlan;
  public Map<String, Object> vitals;
  public String notes;
  public String status;
  public String followUpDate;
  public String createdAt;
  public String updatedAt;

  @Override
  public String toString() {
    return "Encounter{id=" + id + ", patientId=" + patientId + ", chiefComplaint=" + chiefComplaint
        + "}";
  }
}
