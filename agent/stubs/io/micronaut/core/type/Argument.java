package io.micronaut.core.type;

public interface Argument<T> {
    static <T> Argument<T> of(Class<T> type) { throw new UnsupportedOperationException(); }
}
