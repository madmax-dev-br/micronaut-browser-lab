package lab.demo.tasks.model;

public record UpdateTaskRequest(
    String title,
    Boolean done,
    String priority
) {}
