package lab.demo.tasks.service;

import io.micronaut.context.annotation.Value;
import jakarta.annotation.PostConstruct;
import jakarta.inject.Singleton;
import lab.demo.tasks.model.CreateTaskRequest;
import lab.demo.tasks.model.Task;
import lab.demo.tasks.model.UpdateTaskRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Instant;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

@Singleton
public class TaskService {
    private static final Logger LOG = LoggerFactory.getLogger(TaskService.class);

    private final Map<Long, Task> store = new ConcurrentHashMap<>();
    private final AtomicLong sequence = new AtomicLong(0);
    private final long startedAtMs = System.currentTimeMillis();

    @Value("${app.greeting:Hello from Micronaut}")
    private String greeting;

    @Value("${app.environment:default}")
    private String environment;

    @PostConstruct
    void seed() {
        create(new CreateTaskRequest("Inspect Micronaut bytecode in browser", "high"), "system");
        Task second = create(new CreateTaskRequest("Expose HTTP service via local relay", "high"), "system");
        update(second.id(), new UpdateTaskRequest(null, true, null));
        create(new CreateTaskRequest("Test outbound HTTP with endpoint mocks", "medium"), "system");
        LOG.info("Seeded {} initial tasks (env={})", store.size(), environment);
    }

    public List<Task> list(Optional<Boolean> done, Optional<String> query) {
        String needle = query.map(String::trim).filter(s -> !s.isEmpty()).map(String::toLowerCase).orElse(null);
        return store.values().stream()
            .filter(t -> done.map(flag -> t.done() == flag).orElse(true))
            .filter(t -> needle == null || t.title().toLowerCase().contains(needle) || t.priority().toLowerCase().contains(needle))
            .sorted(Comparator.comparingLong(Task::id))
            .toList();
    }

    public Task get(long id) {
        Task task = store.get(id);
        if (task == null) {
            throw new TaskNotFoundException(id);
        }
        return task;
    }

    public Task create(CreateTaskRequest request, String actor) {
        if (request == null || request.title() == null || request.title().isBlank()) {
            throw new IllegalArgumentException("Task title must not be blank");
        }
        long id = sequence.incrementAndGet();
        String priority = (request.priority() == null || request.priority().isBlank())
            ? "normal"
            : request.priority().trim().toLowerCase();
        String by = (actor == null || actor.isBlank()) ? "anonymous" : actor.trim();
        Task task = new Task(id, request.title().trim(), false, priority, by, Instant.now().toString());
        store.put(id, task);
        LOG.info("Created task #{} '{}' (priority={}, by={})", id, task.title(), priority, by);
        return task;
    }

    public Task update(long id, UpdateTaskRequest request) {
        Task existing = get(id);
        if (request == null) {
            return existing;
        }
        String title = (request.title() != null && !request.title().isBlank()) ? request.title().trim() : existing.title();
        boolean done = request.done() != null ? request.done() : existing.done();
        String priority = (request.priority() != null && !request.priority().isBlank())
            ? request.priority().trim().toLowerCase()
            : existing.priority();
        Task updated = new Task(existing.id(), title, done, priority, existing.createdBy(), existing.createdAt());
        store.put(id, updated);
        LOG.info("Updated task #{} (done={}, priority={})", id, done, priority);
        return updated;
    }

    public void delete(long id) {
        Task removed = store.remove(id);
        if (removed == null) {
            throw new TaskNotFoundException(id);
        }
        LOG.info("Deleted task #{}", id);
    }

    public Map<String, Object> stats() {
        long total = store.size();
        long completed = store.values().stream().filter(Task::done).count();
        long pending = total - completed;
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("total", total);
        out.put("completed", completed);
        out.put("pending", pending);
        out.put("greeting", greeting);
        out.put("environment", environment);
        out.put("uptimeMs", System.currentTimeMillis() - startedAtMs);
        return out;
    }

    public String getGreeting() {
        return greeting;
    }

    public String getEnvironment() {
        return environment;
    }

    public long getUptimeMs() {
        return System.currentTimeMillis() - startedAtMs;
    }

    public int count() {
        return store.size();
    }
}
