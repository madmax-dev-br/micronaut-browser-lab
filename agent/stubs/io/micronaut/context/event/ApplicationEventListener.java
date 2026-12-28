package io.micronaut.context.event;

import java.util.EventListener;

public interface ApplicationEventListener<E> extends EventListener {
    void onApplicationEvent(E event);
    default boolean supports(E event) { return true; }
}
