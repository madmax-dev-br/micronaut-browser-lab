package lab.demo.tasks.model;

public record CreateTaskRequest(
    String title,
    String priority
) {}
