package io.micronaut.context.event;

import java.util.EventListener;

public interface BeanCreatedEventListener<T> extends EventListener {
    T onCreated(BeanCreatedEvent<T> event);
}
