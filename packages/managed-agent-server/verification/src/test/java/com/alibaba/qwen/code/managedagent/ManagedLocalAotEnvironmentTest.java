package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Test;
import org.springframework.boot.DefaultBootstrapContext;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.context.event.ApplicationEnvironmentPreparedEvent;
import org.springframework.context.ApplicationListener;
import org.springframework.context.aot.AbstractAotProcessor;
import org.springframework.context.event.SmartApplicationListener;
import org.springframework.core.Ordered;
import org.springframework.core.env.StandardEnvironment;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedLocalAotEnvironmentTest {
    @Test
    void stripsSystemEnvironmentOnlyDuringAotProcessing() {
        String previous = System.getProperty(AbstractAotProcessor.AOT_PROCESSING);
        try {
            System.clearProperty(AbstractAotProcessor.AOT_PROCESSING);
            SpringApplication runtimeApp = ManagedAgentServerApplication.createApplication();
            assertThat(findIsolationListener(runtimeApp)).isNull();

            System.setProperty(AbstractAotProcessor.AOT_PROCESSING, "true");
            SpringApplication aotApp = ManagedAgentServerApplication.createApplication();
            SmartApplicationListener listener = findIsolationListener(aotApp);
            assertThat(listener).isNotNull();
            assertThat(listener.getOrder()).isEqualTo(Ordered.HIGHEST_PRECEDENCE);

            var environment = new StandardEnvironment();
            assertThat(environment.getPropertySources().contains(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME))
                    .isTrue();
            listener.onApplicationEvent(new ApplicationEnvironmentPreparedEvent(
                    new DefaultBootstrapContext(), aotApp, new String[0], environment));
            assertThat(environment.getPropertySources().contains(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME))
                    .isFalse();
            assertThat(environment.getPropertySources().contains(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME))
                    .isTrue();
        } finally {
            if (previous == null) {
                System.clearProperty(AbstractAotProcessor.AOT_PROCESSING);
            } else {
                System.setProperty(AbstractAotProcessor.AOT_PROCESSING, previous);
            }
        }
    }

    private static SmartApplicationListener findIsolationListener(SpringApplication application) {
        for (ApplicationListener<?> listener : application.getListeners()) {
            if (listener instanceof SmartApplicationListener smart
                    && listener.getClass().getEnclosingClass() == ManagedAgentServerApplication.class) {
                return smart;
            }
        }
        return null;
    }
}
