package lab.demo.tasks.model;

public record Task(
    long id,
    String title,
    boolean done,
    String priority,
    String createdBy,
    String createdAt
) {}
