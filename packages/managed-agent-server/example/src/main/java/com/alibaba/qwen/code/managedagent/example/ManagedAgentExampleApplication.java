package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentWebConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration;
import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Import;

@SpringBootConfiguration
@ComponentScan(basePackageClasses = ExampleExtensionSource.class)
@EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
@Import({ManagedAgentConfiguration.class, ManagedAgentWebConfiguration.class})
public class ManagedAgentExampleApplication {
    public static void main(String[] args) {
        SpringApplication.run(ManagedAgentExampleApplication.class, args);
    }
}
