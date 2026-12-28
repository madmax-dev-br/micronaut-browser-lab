package io.micronaut.context;

import io.micronaut.inject.BeanDefinition;
import io.micronaut.inject.BeanDefinitionReference;
import java.util.Collection;

public interface BeanDefinitionRegistry {
    <B> BeanDefinitionRegistry registerBeanDefinition(RuntimeBeanDefinition<B> definition);
    Collection<BeanDefinition<?>> getAllBeanDefinitions();
    Collection<BeanDefinitionReference<?>> getBeanDefinitionReferences();
}
