package com.alibaba.qwen.code.managedagent.adapters.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedPlatformPackageSource;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Platform packages named in a JSON file. The file, the settings and the archive digests are read once, at startup. */
public final class FilePlatformPackageSource implements ManagedPlatformPackageSource {
    private static final int MAX_PACKAGES = 32;
    private static final Set<String> PLATFORMS = Set.of("linux", "darwin");
    private static final Set<String> ARCHITECTURES = Set.of("x64", "arm64", "any");
    private final List<Entry> entries;
    private final Map<Reference, Resolved> archives = new LinkedHashMap<>();

    private record Listing(List<Item> packages) { }

    private record Item(String id, String revision, String archive, Target target, String settings) { }

    public FilePlatformPackageSource(ManagedAgentSettings properties) {
        String file = properties.getExtensions().getPlatformPackagesFile();
        entries = StringUtils.isBlank(file) ? List.of() : read(Path.of(file).toAbsolutePath());
    }

    private List<Entry> read(Path file) {
        var json = new ObjectMapper();
        try {
            var result = new ArrayList<Entry>();
            for (Item item : json.readValue(file.toFile(), Listing.class).packages()) {
                var reference = new Reference(id(), "extension", item.id(), item.revision());
                if (item.target() == null || !PLATFORMS.contains(String.valueOf(item.target().platform()))
                        || !ARCHITECTURES.contains(String.valueOf(item.target().arch()))) {
                    throw new IllegalArgumentException("Package " + item.id() + " needs a valid target");
                }
                Path archive = file.resolveSibling(item.archive());
                try (var input = Files.newInputStream(archive)) {
                    archives.put(reference, new Resolved(reference, archive.toString(), DigestUtils.sha256Hex(input)));
                }
                result.add(new Entry(reference, item.target(),
                        item.settings() == null ? null : settings(json, file.resolveSibling(item.settings()))));
            }
            if (result.size() > MAX_PACKAGES
                    || result.stream().map(entry -> entry.reference().resourceId()).distinct().count() != result.size()) {
                throw new IllegalArgumentException("At most " + MAX_PACKAGES + " packages with distinct IDs are allowed");
            }
            return List.copyOf(result);
        } catch (IOException | RuntimeException error) {
            throw new IllegalStateException("Invalid platform package list " + file, error);
        }
    }

    private static Map<String, String> settings(ObjectMapper json, Path file) throws IOException {
        Map<String, String> values;
        try {
            values = json.readValue(file.toFile(), new TypeReference<>() { });
        } catch (JsonProcessingException error) {
            // The parser's message quotes the file, which holds credentials.
            throw new IllegalArgumentException(file + " must be a JSON object of strings");
        }
        if (!ManagedExtensionPackages.validSettings(values)
                || json.writeValueAsBytes(values).length > ManagedExtensionPackages.MAX_SETTINGS_BYTES) {
            throw new IllegalArgumentException(file + " has an invalid name or value, more than 128 entries or more than 8 KiB");
        }
        return values;
    }

    @Override
    public String id() { return "platform-packages"; }

    @Override
    public List<Entry> platformPackages() { return entries; }

    @Override
    public Resolved resolve(Context context, Reference reference) {
        Resolved resolved = archives.get(reference);
        if (resolved == null) {
            throw new Failure(Failure.Reason.NOT_FOUND, null);
        }
        return resolved;
    }

    @Override
    public InputStream open(Context context, Resolved source) throws IOException {
        return Files.newInputStream(Path.of(source.archiveId()));
    }
}
