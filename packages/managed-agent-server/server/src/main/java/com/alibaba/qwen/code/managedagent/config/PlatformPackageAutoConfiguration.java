package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.adapters.extensions.FilePlatformPackageSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedPlatformPackageSource;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
public class PlatformPackageAutoConfiguration {
    @Bean
    @ConditionalOnMissingBean(ManagedPlatformPackageSource.class)
    public ManagedPlatformPackageSource platformPackageSource(ManagedAgentProperties properties) {
        return new FilePlatformPackageSource(properties);
    }
}
