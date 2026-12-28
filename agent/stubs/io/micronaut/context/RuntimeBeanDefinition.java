package io.micronaut.context;

import io.micronaut.core.type.Argument;
import java.lang.annotation.Annotation;
import java.util.function.Supplier;

public interface RuntimeBeanDefinition<T> {
    static <B> Builder<B> builder(Class<B> beanType, Supplier<B> supplier) {
        throw new UnsupportedOperationException();
    }

    interface Builder<B> {
        Builder<B> qualifier(Qualifier<B> qualifier);
        Builder<B> replaces(Class<? extends B> type);
        Builder<B> scope(Class<? extends Annotation> scope);
        Builder<B> singleton(boolean singleton);
        Builder<B> exposedTypes(Class<?>... types);
        Builder<B> typeArguments(Argument<?>... arguments);
        Builder<B> typeArguments(Class<?> type, Argument<?>... arguments);
        RuntimeBeanDefinition<B> build();
    }
}
