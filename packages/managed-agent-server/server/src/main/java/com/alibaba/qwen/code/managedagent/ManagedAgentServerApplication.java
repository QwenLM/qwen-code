package com.alibaba.qwen.code.managedagent;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentWebConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedDataSourceDefaults;
import com.alibaba.qwen.code.managedagent.config.ManagedLocalConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedLocalSchemaPreflight;
import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.preflight.ManagedAgentPreflight;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.actuate.autoconfigure.opentelemetry.OpenTelemetryAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.tracing.MicrometerTracingAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.tracing.OpenTelemetryTracingAutoConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.autoconfigure.flyway.FlywayMigrationStrategy;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.context.event.ApplicationEnvironmentPreparedEvent;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.source.ConfigurationPropertySources;
import org.springframework.context.ApplicationEvent;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Profile;
import org.springframework.context.aot.AbstractAotProcessor;
import org.springframework.context.event.SmartApplicationListener;
import org.springframework.core.Ordered;
import org.springframework.core.env.Environment;
import org.springframework.core.env.StandardEnvironment;

import javax.sql.DataSource;

import java.util.Arrays;

@SpringBootConfiguration
@EnableConfigurationProperties(DataSourceProperties.class)
@EnableAutoConfiguration(excludeName = {
        "org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.opentelemetry.OpenTelemetryAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.logging.OpenTelemetryLoggingAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.logging.otlp.OtlpLoggingAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.tracing.OpenTelemetryTracingAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.tracing.MicrometerTracingAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.tracing.NoopTracerAutoConfiguration",
        "org.springframework.boot.actuate.autoconfigure.tracing.otlp.OtlpTracingAutoConfiguration"
})
@Import({ManagedAgentConfiguration.class, ManagedAgentWebConfiguration.class, ManagedLocalConfiguration.class,
        ManagedAgentServerApplication.StandaloneTracingAutoConfigurationBridge.class})
public class ManagedAgentServerApplication {
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(name = {
            "io.opentelemetry.sdk.OpenTelemetrySdk",
            "io.micrometer.tracing.otel.bridge.OtelTracer"
    })
    @ConditionalOnProperty(prefix = "qwen.managed-agent.telemetry", name = "enabled", havingValue = "true")
    @Import({OpenTelemetryAutoConfiguration.class, OpenTelemetryTracingAutoConfiguration.class,
            MicrometerTracingAutoConfiguration.class})
    static class StandaloneTracingAutoConfigurationBridge {
    }
    @Bean
    FlywayMigrationStrategy freshManagedSchema(
            @Qualifier("managedAgentDataSource") DataSource source) {
        return new ManagedSchemaConfiguration().freshManagedSchema(source);
    }

    @Bean(name = "managedAgentDataSource", destroyMethod = "close")
    @Profile("!managed-local")
    DruidDataSource standaloneDataSource(Environment environment) {
        var source = new DruidDataSource();
        source.setMaxActive(20);
        source.setMaxWait(30_000);
        source.setValidationQuery("SELECT 1");
        var binder = Binder.get(environment);
        binder.bind("spring.datasource", Bindable.ofInstance(source));
        // Bound here, not through @ConfigurationProperties, which binds only after
        // this method returns: the statement cache defaults must see the final URL
        // and connection properties.
        binder.bind("spring.datasource.druid", Bindable.ofInstance(source));
        ManagedDataSourceDefaults.applyMySqlDefaults(source);
        return source;
    }

    public static void main(String[] args) {
        if (Arrays.asList(args).contains("--check")) {
            System.exit(ManagedAgentPreflight.run(args));
        }
        if (ManagedLocalSchemaPreflight.blocked(System.getenv(), System.err)) {
            System.exit(1);
        }
        createApplication().run(args);
    }

    static SpringApplication createApplication() {
        var application = new SpringApplication(ManagedAgentServerApplication.class);
        if (Boolean.getBoolean(AbstractAotProcessor.AOT_PROCESSING)) {
            application.addListeners(new AotEnvironmentIsolationListener());
        }
        return application;
    }

    private static final class AotEnvironmentIsolationListener implements SmartApplicationListener {
        @Override
        public boolean supportsEventType(Class<? extends ApplicationEvent> eventType) {
            return ApplicationEnvironmentPreparedEvent.class.isAssignableFrom(eventType);
        }

        @Override
        public int getOrder() {
            return Ordered.HIGHEST_PRECEDENCE;
        }

        @Override
        public void onApplicationEvent(ApplicationEvent event) {
            var environment = ((ApplicationEnvironmentPreparedEvent) event).getEnvironment();
            environment.getPropertySources().remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
            environment.getPropertySources().remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
            ConfigurationPropertySources.attach(environment);
        }
    }
}
