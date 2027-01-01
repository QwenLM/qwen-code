package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

@RestController
public final class ExampleDefinitionController {
    private final ExampleDefinitionPreparation preparation;
    private final ExampleExtensionSource source;

    ExampleDefinitionController(ExampleDefinitionPreparation preparation,
            ExampleExtensionSource source) {
        this.preparation = preparation;
        this.source = source;
    }

    @GetMapping("/example/v1/definition")
    AgentDefinition definition() {
        return preparation.definition();
    }

    @GetMapping("/example/v1/extension-pins")
    List<Pin> extensionPins() {
        return preparation.extensionPins();
    }

    @GetMapping("/example/v1/source-observations")
    Map<String, Long> sourceObservations() {
        return source.observations();
    }
}
