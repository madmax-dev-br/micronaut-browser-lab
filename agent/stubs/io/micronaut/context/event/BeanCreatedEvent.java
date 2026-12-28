package io.micronaut.context.event;

import io.micronaut.context.BeanContext;
import io.micronaut.inject.BeanDefinition;

public class BeanCreatedEvent<T> {
    public T getBean() { throw new UnsupportedOperationException(); }
    public BeanDefinition<T> getBeanDefinition() { throw new UnsupportedOperationException(); }
    public BeanContext getSource() { throw new UnsupportedOperationException(); }
}
