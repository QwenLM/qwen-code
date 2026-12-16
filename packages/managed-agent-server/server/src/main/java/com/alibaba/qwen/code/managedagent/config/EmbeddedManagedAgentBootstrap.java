package com.alibaba.qwen.code.managedagent.config;

import org.aopalliance.intercept.MethodInterceptor;
import org.aopalliance.intercept.MethodInvocation;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.aop.ProxyMethodInvocation;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.aop.support.AopUtils;
import org.springframework.aop.target.EmptyTargetSource;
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
        proxy.setTargetSource(EmptyTargetSource.forClass(service));
        proxy.addAdvice(new BridgeAdvice(this, service));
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
        if (active) {
            Object cached = resolvedBeans.get(service);
            if (cached != null) {
                return cached;
            }
        }
        synchronized (this) {
            AnnotationConfigApplicationContext current = context;
            if (!active || current == null || !current.isActive()) {
                throw new IllegalStateException("Embedded Managed Agent is unavailable", initializationFailure);
            }
            return resolvedBeans.computeIfAbsent(service, current::getBean);
        }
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

    private record BridgeAdvice(EmbeddedManagedAgentBootstrap owner, Class<?> service) implements MethodInterceptor {
        @Override
        public Object invoke(MethodInvocation invocation) throws Throwable {
            if (invocation.getMethod().getDeclaringClass() == Object.class) {
                Object proxy = ((ProxyMethodInvocation) invocation).getProxy();
                return switch (invocation.getMethod().getName()) {
                    case "toString" -> "Embedded Managed Agent proxy for " + service.getName();
                    case "equals" -> proxy == invocation.getArguments()[0];
                    default -> System.identityHashCode(proxy);
                };
            }
            return AopUtils.invokeJoinpointUsingReflection(
                    owner.resolve(service), invocation.getMethod(), invocation.getArguments());
        }
    }
}
