package com.alibaba.qwen.code.managedagent.config;

import org.aopalliance.intercept.MethodInterceptor;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.aop.ProxyMethodInvocation;
import org.springframework.aop.TargetSource;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.FactoryBean;
import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.beans.factory.config.AbstractFactoryBean;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.ConfigurableEnvironment;

import java.util.concurrent.ConcurrentHashMap;

public final class EmbeddedManagedAgentBootstrap implements AutoCloseable, SmartInitializingSingleton {
    private static final Logger LOG = LoggerFactory.getLogger(EmbeddedManagedAgentBootstrap.class);

    private final ApplicationContext host;
    private final ConfigurableEnvironment environment;
    private final ConcurrentHashMap<Class<?>, Object> resolvedBeans = new ConcurrentHashMap<>();
    private volatile AnnotationConfigApplicationContext context;
    private volatile RuntimeException initializationFailure;
    private volatile boolean initialized;
    private volatile boolean active;

    public EmbeddedManagedAgentBootstrap(ApplicationContext host, ConfigurableEnvironment environment) {
        this.host = host;
        this.environment = environment;
    }

    public <T> FactoryBean<T> bridge(Class<T> service) {
        return new ServiceFactory<>(this, service);
    }

    private <T> T createProxy(Class<T> service) {
        var proxy = new ProxyFactory();
        if (service.isInterface()) {
            proxy.setInterfaces(service);
        } else {
            proxy.setTargetClass(service);
            proxy.setProxyTargetClass(true);
        }
        proxy.setTargetSource(new ManagedTargetSource<>(this, service));
        proxy.addAdvice(new BridgeAdvice(service));
        return service.cast(proxy.getProxy(host.getClassLoader()));
    }

    public boolean isAvailable() {
        return active && context != null && context.isActive();
    }

    @Override
    public void afterSingletonsInstantiated() {
        initialize();
    }

    private synchronized void initialize() {
        if (initialized) {
            return;
        }
        context = new AnnotationConfigApplicationContext();
        context.setParent(host);
        context.setEnvironment(environment);
        context.register(ManagedAgentConfiguration.class);
        try {
            context.refresh();
            active = true;
        } catch (RuntimeException failure) {
            initializationFailure = failure;
            context.close();
            LOG.warn("Embedded Managed Agent initialization failed; public services will reject invocations", failure);
        } finally {
            initialized = true;
        }
    }

    private Object resolve(Class<?> service) {
        AnnotationConfigApplicationContext current = context;
        if (!active || current == null || !current.isActive()) {
            throw new IllegalStateException("Embedded Managed Agent is unavailable", initializationFailure);
        }
        return resolvedBeans.computeIfAbsent(service, current::getBean);
    }

    @Override
    public synchronized void close() {
        active = false;
        resolvedBeans.clear();
        if (context != null && context.isActive()) {
            context.close();
        }
    }

    private static final class ServiceFactory<T> extends AbstractFactoryBean<T> {
        private final EmbeddedManagedAgentBootstrap owner;
        private final Class<T> service;

        private ServiceFactory(EmbeddedManagedAgentBootstrap owner, Class<T> service) {
            this.owner = owner;
            this.service = service;
        }

        @Override
        public Class<?> getObjectType() {
            return service;
        }

        @Override
        protected T createInstance() {
            return owner.createProxy(service);
        }
    }

    private record ManagedTargetSource<T>(EmbeddedManagedAgentBootstrap owner, Class<T> service) implements TargetSource {
        @Override
        public Class<T> getTargetClass() {
            return service;
        }

        @Override
        public boolean isStatic() {
            return false;
        }

        @Override
        public Object getTarget() {
            return owner.resolve(service);
        }

        @Override
        public void releaseTarget(Object target) {
        }
    }

    private record BridgeAdvice(Class<?> service) implements MethodInterceptor {
        @Override
        public Object invoke(org.aopalliance.intercept.MethodInvocation invocation) throws Throwable {
            if (invocation.getMethod().getDeclaringClass() == Object.class) {
                Object proxy = ((ProxyMethodInvocation) invocation).getProxy();
                return switch (invocation.getMethod().getName()) {
                    case "toString" -> "Embedded Managed Agent proxy for " + service.getName();
                    case "equals" -> proxy == invocation.getArguments()[0];
                    default -> System.identityHashCode(proxy);
                };
            }
            return invocation.proceed();
        }
    }
}
