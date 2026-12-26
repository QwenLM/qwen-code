package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

@Component
public final class ExampleExtensionSource implements ManagedExtensionSource {
    static final Reference SKILL = new Reference("example", "skill", "direct-skill", "1.0.0");
    static final Reference SKILL_V2 = new Reference("example", "skill", "direct-skill", "1.1.0");
    static final Reference SUITE = new Reference("example", "extension", "example-suite", "1.0.0");

    private final Path directory;
    private final Map<Reference, Asset> assets;
    private final AtomicLong resolves = new AtomicLong();
    private final AtomicLong opens = new AtomicLong();

    ExampleExtensionSource(@Value("${example.extension-source-directory:/app/source-archives}")
            String directory) throws IOException {
        this.directory = Path.of(directory).toRealPath();
        this.assets = Map.of(
                SKILL, new Asset("direct-skill.tar.gz"),
                SKILL_V2, new Asset("direct-skill.tar.gz"),
                SUITE, new Asset("example-suite.tar.gz"));
    }

    @Override
    public String id() {
        return "example";
    }

    @Override
    public Resolved resolve(Context context, Reference reference) throws IOException {
        context.checkDeadline();
        Asset asset = asset(context, reference);
        resolves.incrementAndGet();
        try (var archive = Files.newInputStream(directory.resolve(asset.file()))) {
            return new Resolved(reference, asset.file(),
                    org.apache.commons.codec.digest.DigestUtils.sha256Hex(archive));
        }
    }

    @Override
    public InputStream open(Context context, Resolved source) throws IOException {
        Asset asset = asset(context, source.reference());
        if (!asset.file().equals(source.archiveId())) {
            throw new Failure(Failure.Reason.INVALID_SOURCE, null);
        }
        opens.incrementAndGet();
        return Files.newInputStream(directory.resolve(asset.file()));
    }

    private Asset asset(Context context, Reference reference) {
        if (!ExampleDefinitionPreparation.TENANT.equals(context.tenantId())
                || !ExampleDefinitionPreparation.ACTOR.equals(context.actorId())
                || !ExampleDefinitionPreparation.WORKSPACE.equals(context.workspaceId())) {
            throw new Failure(Failure.Reason.NOT_FOUND, null);
        }
        Asset asset = assets.get(reference);
        if (asset == null) {
            throw new Failure(Failure.Reason.NOT_FOUND, null);
        }
        return asset;
    }

    Map<String, Long> observations() {
        return Map.of("resolve", resolves.get(), "open", opens.get());
    }

    private record Asset(String file) {
    }
}
