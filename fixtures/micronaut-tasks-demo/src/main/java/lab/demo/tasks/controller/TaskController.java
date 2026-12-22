package lab.demo.tasks.controller;

import io.micronaut.http.HttpRequest;
import io.micronaut.http.HttpResponse;
import io.micronaut.http.HttpStatus;
import io.micronaut.http.annotation.Body;
import io.micronaut.http.annotation.Controller;
import io.micronaut.http.annotation.Delete;
import io.micronaut.http.annotation.Error;
import io.micronaut.http.annotation.Get;
import io.micronaut.http.annotation.Header;
import io.micronaut.http.annotation.PathVariable;
import io.micronaut.http.annotation.Post;
import io.micronaut.http.annotation.Put;
import io.micronaut.http.annotation.QueryValue;
import lab.demo.tasks.model.CreateTaskRequest;
import lab.demo.tasks.model.Task;
import lab.demo.tasks.model.UpdateTaskRequest;
import lab.demo.tasks.service.TaskNotFoundException;
import lab.demo.tasks.service.TaskService;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

@Controller("/api/tasks")
public class TaskController {
    private final TaskService taskService;

    public TaskController(TaskService taskService) {
        this.taskService = taskService;
    }

    @Get
    public List<Task> list(
        @QueryValue Optional<Boolean> done,
        @QueryValue Optional<String> q
    ) {
        return taskService.list(done, q);
    }

    @Get("/stats")
    public Map<String, Object> stats() {
        return taskService.stats();
    }

    @Get("/{id}")
    public Task getById(@PathVariable long id) {
        return taskService.get(id);
    }

    @Post
    public HttpResponse<Task> create(
        @Body CreateTaskRequest request,
        @Header(value = "X-Actor", defaultValue = "anonymous") String actor
    ) {
        Task created = taskService.create(request, actor);
        return HttpResponse.created(created).header("X-Created-By", created.createdBy());
    }

    @Put("/{id}")
    public Task update(@PathVariable long id, @Body UpdateTaskRequest request) {
        return taskService.update(id, request);
    }

    @Delete("/{id}")
    public HttpResponse<Void> delete(@PathVariable long id) {
        taskService.delete(id);
        return HttpResponse.noContent();
    }

    @Error(exception = TaskNotFoundException.class)
    public HttpResponse<Map<String, Object>> onNotFound(HttpRequest<?> request, TaskNotFoundException ex) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("error", "NOT_FOUND");
        body.put("taskId", ex.getTaskId());
        body.put("message", ex.getMessage());
        body.put("path", request.getPath());
        return HttpResponse.status(HttpStatus.NOT_FOUND).body(body);
    }

    @Error(exception = IllegalArgumentException.class)
    public HttpResponse<Map<String, Object>> onBadRequest(HttpRequest<?> request, IllegalArgumentException ex) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("error", "BAD_REQUEST");
        body.put("message", ex.getMessage());
        body.put("path", request.getPath());
        return HttpResponse.status(HttpStatus.BAD_REQUEST).body(body);
    }
}
