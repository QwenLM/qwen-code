package com.alibaba.qwen.code.managedagent.extensions;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Catalog;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Operation;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Package;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Settings;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedPlatformPackageSource;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedSkillCatalogSource;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.binary.Hex;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.SequenceInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

@Service
public class ManagedExtensionPackageService implements ExtensionPackages {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedExtensionPackageService.class);
    private static final int MAX_REFUSAL_REASONS = 32;
    private static final int MAX_REFUSAL_REASON_CHARS = 512;
    private static final String PLATFORM_ACTOR = "platform-packages";
    private final ExtensionPackageRepository repository;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedAgentSettings properties;
    private final ExtensionArchives archives;
    private final ObjectMapper json;
    private HarnessConnector harness;
    private ManagedSkillGrantAuthorizer skillGrantAuthorizer;
    private Map<String, ManagedExtensionSource> sources = Map.of();
    private List<ManagedSkillCatalogSource> skillSources = List.of();
    private ManagedPlatformPackageSource platformSource;
    private final Semaphore sourceStaging = new Semaphore(16);
    private final Object compiledSourceCacheLock = new Object();
    private final Map<CompiledSourceKey, CompiledSourceArtifact> compiledSourceCache =
            new LinkedHashMap<>(MAX_COMPILED_CACHE_ENTRIES, 0.75f, true);
    private long compiledSourceCacheBytes;
    private final ConcurrentHashMap<CompiledSourceKey, CompletableFuture<CompiledSourceArtifact>> compiledSourceInFlight =
            new ConcurrentHashMap<>();
    private static final int MAX_COMPILED_CACHE_ENTRIES = 64;
    private static final long MAX_COMPILED_CACHE_TOTAL_BYTES = 64L * 1024 * 1024;
    private static final long MAX_COMPILED_CACHE_ENTRY_BYTES = 16L * 1024 * 1024;
    private static final long COMPILED_CACHE_TTL_NANOS = TimeUnit.MINUTES.toNanos(10);
    private static final int MAX_INLINE_IMPORT_SOURCE_BYTES = 256 * 1024;

    private enum ImportMode { REQUEST, SKILL_DEFAULT, PLATFORM }

    private record CompiledSourceKey(
            String providerId, String kind, String sourceDigest, String targetPlatform, String targetArch, String capabilityDigest) {
    }

    private record CompiledSourceArtifact(byte[] descriptorJson, byte[] archiveBytes, long cachedAtNanos) {
        long totalBytes() {
            return (long) descriptorJson.length + archiveBytes.length;
        }

        boolean isExpired(long nowNanos) {
            return nowNanos - cachedAtNanos > COMPILED_CACHE_TTL_NANOS;
        }
    }

    @Autowired
    public void configurePreparation(@Lazy HarnessConnector value) { harness = value; }

    @Autowired(required = false)
    public void configureSkillGrantAuthorizer(ManagedSkillGrantAuthorizer value) {
        skillGrantAuthorizer = value;
    }

    @Autowired(required = false)
    public void configureSources(List<ManagedExtensionSource> providers) {
        Map<String, ManagedExtensionSource> registry = new LinkedHashMap<>();
        for (ManagedExtensionSource source : providers) {
            if (source.id() == null || !source.id().matches("[a-z][a-z0-9-]{0,63}")
                    || registry.putIfAbsent(source.id(), source) != null) {
                throw new IllegalStateException("Invalid or duplicate Managed extension source ID");
            }
        }
        var platforms = registry.values().stream().filter(ManagedPlatformPackageSource.class::isInstance)
                .map(ManagedPlatformPackageSource.class::cast).toList();
        if (platforms.size() > 1) {
            throw new IllegalStateException("Only one Managed platform package source is allowed");
        }
        sources = Map.copyOf(registry);
        platformSource = platforms.isEmpty() ? null : platforms.getFirst();
        if (hasPlatformPackages() && !supported()) {
            throw new IllegalStateException("Platform packages need qwen.managed-agent.extensions.enabled"
                    + " and qwen.managed-agent.extensions.artifact-directory");
        }
        skillSources = new TreeMap<>(registry).values().stream().filter(ManagedSkillCatalogSource.class::isInstance)
                .map(ManagedSkillCatalogSource.class::cast).toList();
    }

    @Override
    public boolean hasSkillCatalog() { return !skillSources.isEmpty(); }

    @Override
    public boolean requiresSkillAllowedToolsCapability(String tenant, String workspace, List<Pin> pins) {
        return skillGrantAuthorizer != null
                && skillGrantAuthorizer.isPolicyEnabled()
                && skillGrantAuthorizer.hasDeclaredSkillAllowedTools(tenant, workspace, pins);
    }

    @Override
    public boolean requiresMcpTrustCapability(String tenant, String workspace, List<Pin> pins) {
        return skillGrantAuthorizer != null
                && skillGrantAuthorizer.isMcpTrustEnabled()
                && skillGrantAuthorizer.hasDeclaredMcpTrust(tenant, workspace, pins);
    }

    @Override
    public boolean requiresSubagentApprovalModeCapability(String tenant, String workspace, List<Pin> pins) {
        return skillGrantAuthorizer != null
                && skillGrantAuthorizer.hasDeclaredSubagentApprovalMode(tenant, workspace, pins);
    }

    @Override
    public String resolveSubagentMaxApprovalMode(
            String tenant, String workspace, String sessionId, Pin pin, String agentName, String declaredMode) {
        if (skillGrantAuthorizer == null) {
            return "default";
        }
        return skillGrantAuthorizer.evaluatePackageSubagentApprovalMode(
                tenant, workspace, sessionId, pin, agentName, declaredMode).maxApprovalMode();
    }

    @Override
    public boolean defaultImportsSupported(String tenant, String actor, String workspace) {
        if (!supported() || !selfServiceSupported()) {
            return false;
        }
        WorkspaceAccess access = workspaces.accessOf(tenant, actor, workspace);
        return access.atLeast(WorkspaceAccess.OPERATOR)
                && (properties.getExtensions().getAllowedActors().contains(actor)
                        || properties.getExtensions().getAllowedActors().contains("*"));
    }

    public List<ManagedSkillCatalogSource.Entry> skillCatalog(String tenant, String actor, String workspace, String requestId) {
        return skillCatalog(context(tenant, actor, workspace, requestId));
    }

    private List<ManagedSkillCatalogSource.Entry> skillCatalog(ManagedExtensionSource.Context context) {
        requireAccess(context.tenantId(), context.actorId(), context.workspaceId(), false);
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Business skill discovery must run outside Managed SQL transactions");
        }
        var entries = new ArrayList<ManagedSkillCatalogSource.Entry>();
        var seen = new HashSet<ManagedExtensionSource.Reference>();
        try {
            for (var source : skillSources) {
                context.checkDeadline();
                var page = source.catalog(context);
                context.checkDeadline();
                if (page == null || page.size() > 256 - entries.size()) {
                    throw invalidSkillCatalog();
                }
                for (var entry : page) {
                    if (entry == null || entry.reference() == null || !source.id().equals(entry.reference().providerId())
                            || !"skill".equals(entry.reference().kind()) || !seen.add(entry.reference())
                            || entry.name() == null || entry.name().isBlank() || entry.name().length() > 128
                            || entry.description() == null || entry.description().length() > 4096 || !validTarget(entry.target())) {
                        throw invalidSkillCatalog();
                    }
                    entries.add(entry);
                }
            }
        } catch (ManagedExtensionSource.Failure error) {
            throw sourceFailure(error);
        } catch (IOException error) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "Skill discovery is unavailable.", error);
        }
        return List.copyOf(entries);
    }

    @Override
    public List<Pin> defaultSkillPins(String tenant, String actor, String workspace, String requestId) {
        var context = context(tenant, actor, workspace, requestId);
        var defaults = skillCatalog(context).stream().filter(ManagedSkillCatalogSource.Entry::preinstall).toList();
        if (defaults.size() > 32 || defaults.stream().map(entry -> List.of(entry.reference().providerId(),
                entry.reference().resourceId())).distinct().count() != defaults.size()) {
            throw invalidSkillCatalog();
        }
        var pins = new ArrayList<Pin>();
        try {
            for (var entry : defaults) {
                context.checkDeadline();
                var command = new ManagedExtensionPackages.SourceImport(entry.reference(), entry.target());
                pins.add(importSource(tenant, actor, workspace, DigestUtils.sha256Hex(encode(command)), command, context,
                        ImportMode.SKILL_DEFAULT, null).pin());
            }
            context.checkDeadline();
        } catch (IOException error) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "Default Skills could not be installed.", error);
        }
        return List.copyOf(pins);
    }

    @Override
    public boolean hasPlatformPackages() { return platformSource != null && !platformSource.platformPackages().isEmpty(); }

    @Override
    public List<Pin> platformPins(String tenant, String workspace, String requestId) {
        var context = context(tenant, PLATFORM_ACTOR, workspace, requestId);
        var pins = new ArrayList<Pin>();
        for (var entry : platformSource.platformPackages()) {
            try {
                var command = new ManagedExtensionPackages.SourceImport(entry.reference(), entry.target());
                Pin pin = importSource(tenant, PLATFORM_ACTOR, workspace, DigestUtils.sha256Hex(encode(command)), command, context,
                        ImportMode.PLATFORM, null).pin();
                pins.add(new Pin(pin.extensionId(), pin.packageRevision(), pin.packageDigest(),
                        platformSettings(tenant, workspace, pin.extensionId(), entry.settings())));
            } catch (IOException | ManagedAgentException error) {
                LOG.warn("Platform package {} could not be installed", entry.reference(), error);
                throw new ManagedAgentException(503, "platform_package_unavailable",
                        "A package that this deployment requires could not be installed.", error);
            }
        }
        return List.copyOf(pins);
    }

    private Long platformSettings(String tenant, String workspace, String extensionId, Map<String, String> values) {
        if (values.isEmpty()) {
            return null;
        }
        var access = access(ImportMode.PLATFORM, tenant, PLATFORM_ACTOR, workspace);
        long current = repository.settings(tenant, PLATFORM_ACTOR, workspace, extensionId, access).settingsRevision();
        if (current > 0 && values.equals(repository.settingsValues(tenant, workspace, extensionId, current))) {
            return current;
        }
        return saveSettings(tenant, PLATFORM_ACTOR, workspace, extensionId, extensionId + "-after-" + current,
                new SettingsCommand(current, values), access).revision();
    }

    /** The platform pins of a Session, fixed when it was created. A selection that drops one is refused. */
    public List<Pin> retainedPlatformPins(String tenant, String workspace, List<Pin> initial, List<Pin> pins) {
        var platform = initial.stream().filter(pin -> {
            var source = repository.get(tenant, workspace, pin).source();
            return source != null && isPlatform(source.reference());
        }).toList();
        if (!pins.containsAll(platform)) {
            throw new ManagedAgentException(409, "platform_package_required",
                    "This Session must keep the deployment's own packages at their current revisions.");
        }
        return platform;
    }

    private boolean isPlatform(ManagedExtensionSource.Reference reference) {
        return platformSource != null && platformSource.id().equals(reference.providerId());
    }

    private ExtensionPackageRepository.Access access(ImportMode mode, String tenant, String actor, String workspace) {
        return mode == ImportMode.PLATFORM ? write -> requireSupported() : write -> requireAccess(tenant, actor, workspace, write);
    }

    private void requireSupported() {
        if (!supported()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Extension packages are unavailable.");
        }
    }

    private static ManagedAgentException invalidSkillCatalog() {
        return new ManagedAgentException(409, "extension_source_invalid", "The Skill catalog contains invalid or conflicting entries.");
    }

    public ManagedExtensionPackageService(ExtensionPackageRepository repository,
            ManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties,
            ExtensionArchives archives, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.repository = repository;
        this.workspaces = workspaces;
        this.properties = properties;
        this.archives = archives;
        this.json = json;
    }
    public Catalog list(String tenant, String actor, String workspace) {
        requireAccess(tenant, actor, workspace, false);
        var packages = repository.list(tenant, workspace).stream().filter(entry -> visible(tenant, actor, workspace, entry)).toList();
        boolean supported = selfServiceSupported();
        return new Catalog(properties.getExtensions().isEnabled() && archives.configured(), packages,
                new ManagedExtensionPackages.SelfService(supported, supported && canPublish(tenant, actor, workspace)));
    }

    public boolean supported() { return properties.getExtensions().isEnabled() && archives.configured(); }

    private boolean visible(String tenant, String actor, String workspace, Package entry) {
        try {
            authorizeSource(tenant, actor, workspace, entry);
            return true;
        } catch (ManagedAgentException error) {
            if (error.getStatus() == 404) {
                return false;
            }
            throw error;
        }
    }

    private void authorizeSource(String tenant, String actor, String workspace, Package entry) {
        if (entry.source() != null) {
            if (isPlatform(entry.source().reference())) {
                throw missing();
            }
            var resolved = resolveSource(context(tenant, actor, workspace, UUID.randomUUID().toString()), entry.source().reference());
            if (!entry.source().reference().equals(resolved.reference())) {
                throw new ManagedAgentException(409, "extension_source_changed", "The saved source identity has changed.");
            }
        }
    }

    private ManagedExtensionSource.Context context(String tenant, String actor, String workspace, String requestId) {
        return new ManagedExtensionSource.Context(tenant, actor, workspace, requestId, Instant.now().plusSeconds(120));
    }

    private ManagedExtensionSource.Resolved resolveSource(ManagedExtensionSource.Context context, ManagedExtensionSource.Reference reference) {
        return resolveSource(context, reference, null);
    }

    private ManagedExtensionSource.Resolved resolveSource(ManagedExtensionSource.Context context,
            ManagedExtensionSource.Reference reference, Instant callerDeadline) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Business extension sources must be resolved outside Managed SQL transactions");
        }
        var provider = sources.get(reference.providerId());
        if (provider == null) {
            throw new ManagedAgentException(503, "extension_source_unavailable", "The extension source provider is unavailable.");
        }
        try {
            checkImportDeadline(callerDeadline);
            context.checkDeadline();
            var result = provider.resolve(context, reference);
            checkImportDeadline(callerDeadline);
            context.checkDeadline();
            if (result == null || result.reference() == null || result.archiveId() == null || result.archiveId().isBlank()
                    || !reference.providerId().equals(result.reference().providerId())
                    || !reference.kind().equals(result.reference().kind()) || !reference.resourceId().equals(result.reference().resourceId())
                    || !reference.revision().equals(result.reference().revision())) {
                throw new ManagedAgentException(409, "extension_source_invalid", "The extension source returned a different reference.");
            }
            if (result.expectedDigest() != null) {
                requireDigest(result.expectedDigest());
            }
            return result;
        } catch (ManagedExtensionSource.Failure error) {
            throw sourceFailure(error);
        } catch (IOException error) {
            checkImportDeadline(callerDeadline);
            throw new ManagedAgentException(503, "extension_source_unavailable", "The extension source is unavailable.", error);
        }
    }

    private static ManagedAgentException sourceFailure(ManagedExtensionSource.Failure error) {
        return switch (error.reason()) {
            case NOT_FOUND -> new ManagedAgentException(404, "extension_package_not_found", "Extension package was not found.", error);
            case UNAVAILABLE -> new ManagedAgentException(503, "extension_source_unavailable", "The extension source is unavailable.", error);
            case INVALID_SOURCE -> new ManagedAgentException(409, "extension_source_invalid", "The extension source archive is invalid.", error);
        };
    }

    public ManagedExtensionPackages.SourceImportResult importSource(String tenant, String actor, String workspace,
            String key, ManagedExtensionPackages.SourceImport command) throws IOException {
        return importSource(tenant, actor, workspace, key, command, null);
    }

    public ManagedExtensionPackages.SourceImportResult importSource(String tenant, String actor, String workspace,
            String key, ManagedExtensionPackages.SourceImport command, Instant deadline) throws IOException {
        ManagedAgentService.validateIdempotencyKey(key);
        if (command != null && command.reference() != null && isPlatform(command.reference())) {
            throw missing();
        }
        Instant defaultDeadline = Instant.now().plusSeconds(120);
        Instant sourceDeadline = deadline != null && deadline.isBefore(defaultDeadline) ? deadline : defaultDeadline;
        return importSource(tenant, actor, workspace, key, command,
                new ManagedExtensionSource.Context(tenant, actor, workspace,
                        operationId(tenant, actor, workspace, "source-import", key), sourceDeadline),
                ImportMode.REQUEST, deadline);
    }

    private ManagedExtensionPackages.SourceImportResult importSource(String tenant, String actor, String workspace,
            String key, ManagedExtensionPackages.SourceImport command, ManagedExtensionSource.Context context,
            ImportMode mode, Instant deadline) throws IOException {
        var access = access(mode, tenant, actor, workspace);
        access.require(true);
        if (command == null || command.reference() == null || command.target() == null) {
            throw invalid();
        }
        decodeImportMetadata(encode(new ManagedExtensionPackages.ImportMetadata(command.reference().kind(), command.target(), "0".repeat(64), 1, null)));
        String requestDigest = DigestUtils.sha256Hex(encode(command));
        String operationId = operationId(tenant, actor, workspace, switch (mode) {
            case REQUEST -> "source-import";
            case SKILL_DEFAULT -> "skill-default";
            case PLATFORM -> "platform-package";
        }, key);
        Operation recorded = repository.prepareSourceImportOrFindSettled(tenant, actor, workspace, operationId,
                requestDigest, command, access);
        if (recorded != null && "settled".equals(recorded.state())) {
            return sourceResult(tenant, workspace, recorded);
        }
        if (mode == ImportMode.PLATFORM) {
            requirePreparation();
        } else {
            requireSelfService();
        }
        checkImportDeadline(deadline);
        var resolved = resolveSource(context, command.reference(), deadline);
        String capabilityDigest = properties != null && properties.getHarness() != null
                ? Objects.toString(properties.getHarness().getCapabilityDigest(), "") : "";
        CompiledSourceKey cacheKey = resolved.expectedDigest() == null ? null : new CompiledSourceKey(
                resolved.reference().providerId(), resolved.reference().kind(), resolved.expectedDigest(),
                command.target().platform(), command.target().arch(), capabilityDigest);
        CompiledSourceArtifact cached = cachedCompiledArtifact(cacheKey);
        if (cached != null) {
            return publishCachedSource(tenant, actor, workspace, operationId, requestDigest, command,
                    resolved.reference(), resolved.expectedDigest(), cached, mode);
        }
        CompletableFuture<CompiledSourceArtifact> leader = null;
        if (cacheKey != null) {
            var candidate = new CompletableFuture<CompiledSourceArtifact>();
            var existing = compiledSourceInFlight.putIfAbsent(cacheKey, candidate);
            if (existing != null) {
                CompiledSourceArtifact shared = awaitCompiledArtifact(existing, deadline);
                if (shared == null) {
                    shared = cachedCompiledArtifact(cacheKey);
                }
                if (shared != null) {
                    return publishCachedSource(tenant, actor, workspace, operationId, requestDigest, command,
                            resolved.reference(), resolved.expectedDigest(), shared, mode);
                }
            } else {
                leader = candidate;
            }
        }
        CompiledSourceArtifact producedArtifact = null;
        try {
            if (!sourceStaging.tryAcquire()) {
                throw new ManagedAgentException(503, "extension_staging_busy", "Extension source staging is busy.");
            }
            Path temporary = null;
            try {
                temporary = Files.createTempFile("managed-extension-source-", ".archive");
                var hash = DigestUtils.getSha256Digest();
                long length = 0;
                try (var source = sources.get(resolved.reference().providerId()).open(context, resolved);
                        var output = Files.newOutputStream(temporary)) {
                    byte[] buffer = new byte[64 * 1024];
                    int count;
                    while ((count = source.read(buffer)) != -1) {
                        checkImportDeadline(deadline);
                        context.checkDeadline();
                        length += count;
                        if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
                            throw new ManagedAgentException(413, "extension_package_too_large", "Extension source exceeds 100 MiB.");
                        }
                        hash.update(buffer, 0, count);
                        output.write(buffer, 0, count);
                    }
                    checkImportDeadline(deadline);
                    context.checkDeadline();
                } catch (IOException error) {
                    checkImportDeadline(deadline);
                    throw new ManagedAgentException(503, "extension_source_unavailable", "The extension source archive cannot be read.", error);
                }
                String sourceDigest = Hex.encodeHexString(hash.digest());
                if (length == 0 || resolved.expectedDigest() != null && !resolved.expectedDigest().equals(sourceDigest)) {
                    throw new ManagedAgentException(409, "extension_source_changed", "The source archive does not match its revision.");
                }
                var input = decodeImportMetadata(encode(new ManagedExtensionPackages.ImportMetadata(
                        resolved.reference().kind(), command.target(), sourceDigest, 1, null)));
                checkImportDeadline(deadline);
                try (var source = Files.newInputStream(temporary);
                        var prepared = prepareCall(() -> deadline == null
                                ? harness.preparePackage(envelope(tenant, actor, workspace, input), source)
                                : harness.preparePackage(envelope(tenant, actor, workspace, input), source, deadline))) {
                    JsonNode descriptor = json.valueToTree(prepared.descriptor());
                    byte[][] capturedArchive = new byte[1][];
                    var result = publishPreparedSource(tenant, actor, workspace, operationId, requestDigest, command,
                            resolved.reference(), sourceDigest, descriptor, mode,
                            () -> uploadPreparedArchive(tenant, workspace, descriptor.path("packageDigest").asText(),
                                    prepared.archive(), cacheKey != null, capturedArchive));
                    if (cacheKey != null) {
                        byte[] archiveBytes = capturedArchive[0];
                        if (archiveBytes == null) {
                            archiveBytes = readBoundedBytes(prepared.archive(), (int) MAX_COMPILED_CACHE_ENTRY_BYTES);
                        }
                        if (archiveBytes != null) {
                            producedArtifact = cacheCompiledArtifact(cacheKey, descriptor, archiveBytes);
                        }
                    }
                    return result;
                }
            } catch (ManagedExtensionSource.Failure error) {
                throw sourceFailure(error);
            } finally {
                try {
                    if (temporary != null) {
                        Files.deleteIfExists(temporary);
                    }
                } finally {
                    sourceStaging.release();
                }
            }
        } finally {
            if (leader != null) {
                compiledSourceInFlight.remove(cacheKey, leader);
                leader.complete(producedArtifact);
            }
        }
    }

    private ManagedExtensionPackages.SourceImportResult publishCachedSource(
            String tenant, String actor, String workspace, String operationId, String requestDigest,
            ManagedExtensionPackages.SourceImport command, ManagedExtensionSource.Reference reference,
            String sourceDigest, CompiledSourceArtifact cached, ImportMode mode) throws IOException {
        JsonNode descriptor = json.readTree(cached.descriptorJson());
        return publishPreparedSource(tenant, actor, workspace, operationId, requestDigest, command,
                reference, sourceDigest, descriptor, mode,
                () -> archives.putVerified(tenant, workspace, descriptor.path("packageDigest").asText(),
                        cached.archiveBytes()));
    }

    private CompiledSourceArtifact cachedCompiledArtifact(CompiledSourceKey key) {
        if (key == null) {
            return null;
        }
        long now = System.nanoTime();
        synchronized (compiledSourceCacheLock) {
            CompiledSourceArtifact cached = compiledSourceCache.get(key);
            if (cached != null && cached.isExpired(now)) {
                compiledSourceCache.remove(key);
                compiledSourceCacheBytes -= cached.totalBytes();
                return null;
            }
            return cached;
        }
    }

    private CompiledSourceArtifact awaitCompiledArtifact(
            CompletableFuture<CompiledSourceArtifact> inFlight, Instant deadline) {
        try {
            if (deadline == null) {
                return inFlight.get();
            }
            long remainingNanos = Duration.between(Instant.now(), deadline).toNanos();
            if (remainingNanos <= 0L) {
                checkImportDeadline(deadline);
                return null;
            }
            return inFlight.get(remainingNanos, TimeUnit.NANOSECONDS);
        } catch (TimeoutException error) {
            checkImportDeadline(deadline);
            return null;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new ManagedAgentException(503, "extension_source_unavailable",
                    "Extension source import was interrupted.", error);
        } catch (ExecutionException error) {
            return null;
        }
    }

    private long uploadPreparedArchive(String tenant, String workspace, String digest, InputStream source,
            boolean captureForCache, byte[][] capturedArchive) throws IOException {
        if (!captureForCache) {
            return archives.put(tenant, workspace, digest, source);
        }
        var tee = new BoundedTeeInputStream(source, (int) MAX_COMPILED_CACHE_ENTRY_BYTES);
        long uploaded = archives.put(tenant, workspace, digest, tee);
        capturedArchive[0] = tee.capturedBytes();
        return uploaded;
    }

    private static final class BoundedTeeInputStream extends FilterInputStream {
        private final int maxBytes;
        private ByteArrayOutputStream captured = new ByteArrayOutputStream();
        private boolean eof;

        private BoundedTeeInputStream(InputStream in, int maxBytes) {
            super(in);
            this.maxBytes = maxBytes;
        }

        @Override
        public int read() throws IOException {
            int value = super.read();
            if (value == -1) {
                eof = true;
            } else if (captured != null) {
                if (captured.size() < maxBytes) {
                    captured.write(value);
                } else {
                    captured = null;
                }
            }
            return value;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            int count = super.read(buffer, offset, length);
            if (count == -1) {
                eof = true;
            } else if (count > 0 && captured != null) {
                if ((long) captured.size() + count <= maxBytes) {
                    captured.write(buffer, offset, count);
                } else {
                    captured = null;
                }
            }
            return count;
        }

        private byte[] capturedBytes() {
            return eof && captured != null && captured.size() > 0 ? captured.toByteArray() : null;
        }
    }

    @FunctionalInterface
    private interface ArchiveUploader {
        long upload() throws IOException;
    }

    private ManagedExtensionPackages.SourceImportResult publishPreparedSource(
            String tenant, String actor, String workspace, String operationId, String requestDigest,
            ManagedExtensionPackages.SourceImport command, ManagedExtensionSource.Reference reference,
            String sourceDigest, JsonNode descriptor, ImportMode mode, ArchiveUploader uploader) throws IOException {
        String digest = descriptor.path("packageDigest").asText();
        requireDigest(digest);
        var manifest = decodeManifest(Base64.getUrlEncoder().withoutPadding()
                .encodeToString(json.writeValueAsBytes(descriptor.get("manifest"))));
        if (!command.target().equals(manifest.target())) {
            throw new ManagedAgentException(409, "package_target_mismatch", "Prepared package target differs.");
        }
        String id = "ext_" + UUID.nameUUIDFromBytes(ManagedSchemaKeys.key("source", tenant, workspace,
                reference.providerId(), reference.kind(), reference.resourceId()).getBytes(StandardCharsets.UTF_8));
        var previous = repository.findLatestCatalogPackage(tenant, workspace, id);
        if (previous.isPresent() && !previous.get().manifest().name().equals(manifest.name())) {
            throw new ManagedAgentException(409, "extension_namespace_conflict", "An update must retain the package namespace.");
        }
        var origin = new SourceOrigin(reference, sourceDigest, requestDigest);
        var skill = standaloneSkill(descriptor, reference.kind(), manifest);
        if (mode == ImportMode.SKILL_DEFAULT && skill == null) {
            throw new ManagedAgentException(409, "extension_skill_unavailable", "The Harness must provide compiled default Skill metadata.");
        }
        String permissionDeclarationsJson = skillGrantAuthorizer == null
                ? null : skillGrantAuthorizer.extractPermissionDeclarationsJson(descriptor);
        var access = access(mode, tenant, actor, workspace);
        var operation = repository.preparePublish(tenant, actor, workspace, previous.isPresent() ? id : null, id,
                digest, operationId, requestDigest, encode(manifest), origin, skill, mode != ImportMode.REQUEST,
                permissionDeclarationsJson, access);
        if (!"settled".equals(operation.state())) {
            long bytes = uploader.upload();
            operation = repository.finishPublish(tenant, actor, workspace, id, operation.packageDigest(), operationId,
                    bytes, operation, access);
            return new ManagedExtensionPackages.SourceImportResult(operation, origin,
                    new Pin(operation.extensionId(), operation.revision(), operation.packageDigest(), null));
        }
        return sourceResult(tenant, workspace, operation);
    }

    private static byte[] readBoundedBytes(InputStream source, int maxBytes) {
        if (source == null) {
            return null;
        }
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            int count;
            while ((count = source.read(buffer)) != -1) {
                if ((long) out.size() + count > maxBytes) {
                    return null;
                }
                out.write(buffer, 0, count);
            }
            return out.size() > 0 ? out.toByteArray() : null;
        } catch (IOException ignored) {
            return null;
        }
    }

    private CompiledSourceArtifact cacheCompiledArtifact(
            CompiledSourceKey key, JsonNode descriptor, byte[] archiveBytes) {
        try {
            if (archiveBytes.length == 0) {
                return null;
            }
            String expectedDigest = descriptor.path("packageDigest").asText("");
            if (!DigestUtils.sha256Hex(archiveBytes).equals(expectedDigest)) {
                return null;
            }
            byte[] descriptorBytes = json.writeValueAsBytes(descriptor);
            long now = System.nanoTime();
            var artifact = new CompiledSourceArtifact(descriptorBytes, archiveBytes, now);
            long size = artifact.totalBytes();
            if (size > MAX_COMPILED_CACHE_ENTRY_BYTES) {
                return null;
            }
            synchronized (compiledSourceCacheLock) {
                var existing = compiledSourceCache.get(key);
                if (existing != null) {
                    if (!existing.isExpired(now)) {
                        return existing;
                    }
                    compiledSourceCache.remove(key);
                    compiledSourceCacheBytes -= existing.totalBytes();
                }
                var entries = compiledSourceCache.entrySet().iterator();
                while (entries.hasNext() && (compiledSourceCache.size() >= MAX_COMPILED_CACHE_ENTRIES
                        || compiledSourceCacheBytes + size > MAX_COMPILED_CACHE_TOTAL_BYTES)) {
                    var eldest = entries.next();
                    entries.remove();
                    compiledSourceCacheBytes -= eldest.getValue().totalBytes();
                }
                compiledSourceCache.put(key, artifact);
                compiledSourceCacheBytes += size;
            }
            return artifact;
        } catch (IOException ignored) {
            // Best-effort in-memory cache; never fail an already settled import.
            return null;
        }
    }

    public ManagedExtensionPackages.SourceImportResult sourceReceipt(String tenant, String actor, String workspace, String operationId) {
        var command = repository.sourceImport(tenant, actor, workspace, operationId,
                write -> requireAccess(tenant, actor, workspace, write));
        var operation = repository.findOperation(tenant, actor, workspace, operationId, DigestUtils.sha256Hex(encode(command)),
                write -> requireAccess(tenant, actor, workspace, write));
        return operation == null ? new ManagedExtensionPackages.SourceImportResult(operationId, "pending", command.reference(), null, null, null)
                : sourceResult(tenant, workspace, operation);
    }

    public ManagedExtensionPackages.SourceImportResult lookupSourceImport(String tenant, String actor, String workspace, String key) {
        ManagedAgentService.validateIdempotencyKey(key);
        return sourceReceipt(tenant, actor, workspace, operationId(tenant, actor, workspace, "source-import", key));
    }

    private ManagedExtensionPackages.SourceImportResult sourceResult(String tenant, String workspace, Operation operation) {
        Package saved = repository.publication(tenant, workspace, operation);
        if (saved.source() == null) {
            throw missing();
        }
        return new ManagedExtensionPackages.SourceImportResult(operation, saved.source(), saved.pin());
    }

    public boolean canPublish(String tenant, String actor, String workspace) {
        return workspaces.accessOf(tenant, actor, workspace).atLeast(WorkspaceAccess.OPERATOR)
                && properties.getExtensions().isEnabled() && archives.configured()
                && (properties.getExtensions().getAllowedActors().contains(actor)
                || properties.getExtensions().getAllowedActors().contains("*"));
    }

    private static ManagedExtensionPackages.StandaloneSkill standaloneSkill(JsonNode descriptor, String kind, Manifest manifest) {
        JsonNode skill = descriptor.get("standaloneSkill");
        if (skill == null) {
            return null;
        }
        if (!"skill".equals(kind) || !skill.path("name").isTextual() || !skill.path("description").isTextual()
                || !skill.path("name").asText().startsWith(manifest.name() + ":") || !skill.path("userInvocable").isBoolean()
                || !skill.path("catalogEntryBytes").isIntegralNumber() || !skill.path("catalogEntryBytes").canConvertToInt()) {
            throw invalidSkillCatalog();
        }
        try {
            return new ManagedExtensionPackages.StandaloneSkill(skill.get("name").textValue(), skill.get("description").textValue(),
                    skill.get("userInvocable").booleanValue(), skill.get("catalogEntryBytes").intValue());
        } catch (IllegalArgumentException error) {
            throw invalidSkillCatalog();
        }
    }

    private static boolean validTarget(ManagedExtensionPackages.Target target) {
        return target != null && target.platform() != null && target.arch() != null
                && Set.of("linux", "darwin").contains(target.platform()) && Set.of("x64", "arm64", "any").contains(target.arch());
    }

    private boolean supportsPreparation() { return harness != null && harness.supportsPackagePreparation(); }

    public boolean selfServiceSupported() { return properties.getExtensions().isSelfServiceEnabled() && supportsPreparation(); }

    public boolean runtimeSkillImportEnabled() { return selfServiceSupported() && properties.getExtensions().isRuntimeSkillImportEnabled(); }

    private void requireSelfService() {
        if (!selfServiceSupported()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Managed self-service installation is unavailable.");
        }
    }

    public ManagedExtensionPackages.ImportMetadata decodeImportMetadata(String encoded) {
        try {
            if (encoded == null || encoded.length() > 16 * 1024) {
                throw invalid();
            }
            var input = json.readValue(encoded, ManagedExtensionPackages.ImportMetadata.class);
            if (input == null || input.sourceKind() == null || !Set.of("skill", "extension", "mcp").contains(input.sourceKind())
                    || input.compilerVersion() != 1 || !validTarget(input.target())
                    || input.packageName() != null && !input.packageName().matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")) {
                throw invalid();
            }
            requireDigest(input.sourceDigest());
            return input;
        } catch (IOException | IllegalArgumentException error) {
            throw invalid();
        }
    }

    public Operation importPackage(String tenant, String actor, String workspace, String extensionId,
            String key, String encodedMetadata, InputStream source, long length) throws IOException {
        requireExecutionAccess(tenant, actor, workspace);
        requireSelfService();
        ManagedAgentService.validateIdempotencyKey(key);
        var input = decodeImportMetadata(encodedMetadata);
        if (extensionId != null) {
            requireId(extensionId);
            if (repository.findLatestCatalogPackage(tenant, workspace, extensionId).isEmpty()) {
                throw missing();
            }
        }
        if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
            throw new ManagedAgentException(413, "payload_too_large", "Extension input exceeds 100 MiB.");
        }
        requirePreparation();
        InputStream prepareStream = source;
        CompiledSourceKey cacheKey = null;
        if (source != null && length <= MAX_INLINE_IMPORT_SOURCE_BYTES) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            boolean overflow = false;
            int read;
            while ((read = source.read(buffer)) != -1) {
                out.write(buffer, 0, read);
                if (out.size() > MAX_INLINE_IMPORT_SOURCE_BYTES) {
                    overflow = true;
                    break;
                }
            }
            if (overflow) {
                prepareStream = new SequenceInputStream(new ByteArrayInputStream(out.toByteArray()), source);
            } else {
                byte[] bufferedSource = out.toByteArray();
                prepareStream = new ByteArrayInputStream(bufferedSource);
                String actualDigest = DigestUtils.sha256Hex(bufferedSource);
                if (actualDigest.equals(input.sourceDigest())) {
                    String capabilityDigest = properties != null && properties.getHarness() != null
                            ? Objects.toString(properties.getHarness().getCapabilityDigest(), "") : "";
                    cacheKey = new CompiledSourceKey(
                            "import:" + tenant,
                            input.sourceKind() + ":" + Objects.toString(input.packageName(), ""),
                            actualDigest,
                            input.target().platform(),
                            input.target().arch(),
                            capabilityDigest);
                    CompiledSourceArtifact cached = cachedCompiledArtifact(cacheKey);
                    if (cached != null) {
                        return publishPreparedImport(tenant, actor, workspace, extensionId, key, input,
                                json.readTree(cached.descriptorJson()),
                                digest -> archives.putVerified(tenant, workspace, digest, cached.archiveBytes()));
                    }
                }
            }
        }
        InputStream effectiveStream = prepareStream;
        try (var prepared = prepareCall(() -> harness.preparePackage(envelope(tenant, actor, workspace, input), effectiveStream))) {
            JsonNode descriptor = json.valueToTree(prepared.descriptor());
            byte[][] capturedArchive = new byte[1][];
            boolean capture = cacheKey != null;
            Operation settled = publishPreparedImport(tenant, actor, workspace, extensionId, key, input, descriptor,
                    digest -> uploadPreparedArchive(tenant, workspace, digest, prepared.archive(), capture, capturedArchive));
            if (cacheKey != null && capturedArchive[0] != null) {
                cacheCompiledArtifact(cacheKey, descriptor, capturedArchive[0]);
            }
            return settled;
        }
    }

    private Operation publishPreparedImport(String tenant, String actor, String workspace, String extensionId,
            String key, ManagedExtensionPackages.ImportMetadata input, JsonNode descriptor,
            DigestArchiveUploader uploader) throws IOException {
        String digest = descriptor.path("packageDigest").asText();
        requireDigest(digest);
        var manifest = decodeManifest(Base64.getUrlEncoder().withoutPadding()
                .encodeToString(json.writeValueAsBytes(descriptor.get("manifest"))));
        if (!input.target().equals(manifest.target())) {
            throw new ManagedAgentException(409, "package_target_mismatch", "Prepared package target differs.");
        }
        String permissionDeclarationsJson = skillGrantAuthorizer == null
                ? null : skillGrantAuthorizer.extractPermissionDeclarationsJson(descriptor);
        return publishWithUploader(tenant, actor, workspace, extensionId, digest, key, manifest,
                () -> uploader.upload(digest),
                standaloneSkill(descriptor, input.sourceKind(), manifest), permissionDeclarationsJson);
    }

    @FunctionalInterface
    private interface DigestArchiveUploader {
        long upload(String digest) throws IOException;
    }

    public JsonNode inspection(String tenant, String actor, String workspace, Pin pin) throws IOException {
        requireExecutionAccess(tenant, actor, workspace);
        requirePreparation();
        Package saved = get(tenant, actor, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
        var input = new ManagedExtensionPackages.ImportMetadata("extension", saved.manifest().target(), pin.packageDigest(), 1, null);
        try (var lease = archive(tenant, actor, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
                var source = Files.newInputStream(lease.path(), LinkOption.NOFOLLOW_LINKS)) {
            JsonNode result = json.valueToTree(prepareCall(() -> harness.inspectPackage(envelope(tenant, actor, workspace, input), source)));
            if (!result.isObject() || !result.path("files").isArray() || result.path("files").size() > 256
                    || !result.path("fileCount").canConvertToInt() || result.path("fileCount").asInt() < result.path("files").size()
                    || !json.valueToTree(saved.manifest()).equals(result.path("manifest"))
                    || !result.path("skills").isArray() || !result.path("mcpServers").isArray() || !result.path("settings").isArray()) {
                throw new ManagedAgentException(409, "extension_inspection_invalid", "Package inspection could not be verified.");
            }
            return skillGrantAuthorizer == null ? result
                    : skillGrantAuthorizer.annotateInspection(tenant, workspace, pin,
                            skillGrantAuthorizer.publisherForPin(tenant, workspace, pin), result);
        }
    }

    public JsonNode preview(String tenant, String actor, String workspace, String encodedMetadata,
            InputStream source, long length) {
        requireExecutionAccess(tenant, actor, workspace);
        requireSelfService();
        var input = decodeImportMetadata(encodedMetadata);
        requirePreparation();
        if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
            throw new ManagedAgentException(413, "payload_too_large", "Extension input exceeds 100 MiB.");
        }
        JsonNode result = json.valueToTree(prepareCall(() -> harness.previewPackage(envelope(tenant, actor, workspace, input), source)));
        if (!result.isObject() || !result.path("files").isArray() || result.path("files").size() > 256
                || !result.path("skills").isArray() || !result.path("mcpServers").isArray() || !result.path("settings").isArray()) {
            throw new ManagedAgentException(409, "extension_inspection_invalid", "Package preview could not be verified.");
        }
        return skillGrantAuthorizer == null ? result
                : skillGrantAuthorizer.annotateInspection(tenant, workspace, null,
                        skillGrantAuthorizer.publisherForPreview(tenant, actor, workspace), result);
    }

    private Map<String, Object> envelope(String tenant, String actor, String workspace, ManagedExtensionPackages.ImportMetadata input) {
        return Map.of("tenantId", tenant, "workspaceId", workspace, "actorKey", DigestUtils.sha256Hex(actor),
                "input", json.convertValue(input, json.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class)));
    }

    private void requirePreparation() {
        if (!supportsPreparation()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Managed package preparation is unavailable.");
        }
    }

    private <T> T prepareCall(Supplier<T> call) {
        try {
            return call.get();
        } catch (HarnessHttpFailure error) {
            int status = error.getStatusCode();
            String code = error.getErrorCode();
            if (status >= 400 && status < 500 && code != null && code.matches("[a-z][a-z0-9_]{0,127}")) {
                List<String> reasons = refusalReasons(error.getResponseBody());
                if (!reasons.isEmpty()) {
                    LOG.warn("Managed package preparation was refused code={} reasons={}", code, json.valueToTree(reasons));
                }
                throw new ManagedAgentException(status, code, "Managed package preparation was refused.",
                        reasons.isEmpty() ? Map.of() : Map.of("reasons", reasons));
            }
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Managed package preparation is unavailable.");
        } catch (HarnessFailure error) {
            throw new ManagedAgentException(503, "package_preparation_unavailable", "Managed package preparation is unavailable.");
        }
    }

    private List<String> refusalReasons(String body) {
        List<String> reasons = new ArrayList<>();
        try {
            for (JsonNode reason : json.readTree(StringUtils.defaultString(body)).path("reasons")) {
                if (reason.isTextual() && reasons.size() < MAX_REFUSAL_REASONS) {
                    String text = reason.textValue();
                    reasons.add(text.substring(0, text.offsetByCodePoints(0,
                            Math.min(MAX_REFUSAL_REASON_CHARS, text.codePointCount(0, text.length())))));
                }
            }
        } catch (JsonProcessingException malformed) {
            return List.of();
        }
        return reasons;
    }

    public void requireExecutionAccess(String tenant, String actor, String workspace) {
        requireAccess(tenant, actor, workspace, true);
    }

    public void requireSelection(String tenant, String actor, String workspace, List<Pin> pins) {
        requireSelection(tenant, actor, workspace, pins, null);
    }

    private record AuthorizedSelection(String tenant, String actor, String workspace, List<Pin> pins, List<Pin> platform,
            List<Package> packages, List<ManagedExtensionPackages.StandaloneSkill> standaloneSkills, Instant deadline) implements Selection {
        @Override
        public boolean hasAgents() {
            return packages.stream().anyMatch(pkg -> pkg.manifest().components().contains("agents"));
        }
    }

    public Selection authorizeSelection(String tenant, String actor, String workspace, List<Pin> pins, List<Pin> platform) {
        var saved = selection(tenant, actor, workspace, pins, platform);
        var skills = new ArrayList<ManagedExtensionPackages.StandaloneSkill>();
        for (Package entry : saved) {
            if (platform.stream().noneMatch(pin -> pin.extensionId().equals(entry.pin().extensionId()))) {
                authorizeSource(tenant, actor, workspace, entry);
            }
            var skill = repository.standaloneSkill(tenant, workspace, entry.pin());
            if (skill != null) {
                skills.add(skill);
            }
        }
        return new AuthorizedSelection(tenant, actor, workspace, List.copyOf(pins), List.copyOf(platform), saved, List.copyOf(skills), Instant.now().plusSeconds(120));
    }

    public void requireSelection(String tenant, String actor, String workspace, List<Pin> pins, Selection authorization) {
        var saved = selection(tenant, actor, workspace, pins,
                authorization instanceof AuthorizedSelection authorized ? authorized.platform() : List.of());
        if (authorization instanceof AuthorizedSelection frozen && tenant.equals(frozen.tenant()) && actor.equals(frozen.actor())
                && workspace.equals(frozen.workspace()) && pins.equals(frozen.pins()) && saved.equals(frozen.packages())
                && Instant.now().isBefore(frozen.deadline())) {
            return;
        }
        if (authorization != null || saved.stream().anyMatch(entry -> entry.source() != null)) {
            throw new ManagedAgentException(409, "extension_selection_changed", "Authorize the complete extension selection before admission.");
        }
    }

    private List<Package> selection(String tenant, String actor, String workspace, List<Pin> pins, List<Pin> platform) {
        boolean deploymentOnly = pins != null && !platform.isEmpty()
                && pins.stream().allMatch(pin -> pin != null && platform.contains(pin));
        if (!deploymentOnly) {
            requireExecutionAccess(tenant, actor, workspace);
        }
        if (pins == null || pins.size() > 32 || pins.stream().anyMatch(Objects::isNull)
                || pins.stream().map(Pin::extensionId).distinct().count() != pins.size()) {
            throw invalid();
        }
        var saved = new ArrayList<Package>();
        for (Pin pin : pins) {
            saved.add(repository.get(tenant, workspace, pin));
            if (pin.settingsRevision() != null && !repository.hasSettings(tenant, workspace, pin)) {
                throw missing();
            }
        }
        return List.copyOf(saved);
    }

    public Manifest decodeManifest(String encoded) {
        try {
            if (encoded == null || encoded.length() > ((ManagedExtensionPackages.MAX_MANIFEST_BYTES + 2) / 3) * 4) {
                throw invalid();
            }
            byte[] bytes = Base64.getUrlDecoder().decode(encoded);
            if (bytes.length > ManagedExtensionPackages.MAX_MANIFEST_BYTES) {
                throw invalid();
            }
            Manifest manifest = json.readValue(bytes, Manifest.class);
            if (manifest == null || manifest.schemaVersion() != 1 || manifest.compilerVersion() != 1
                    || manifest.name() == null || !manifest.name().matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
                    || manifest.version() == null || manifest.version().isBlank() || manifest.version().length() > 128
                    || !validTarget(manifest.target())
                    || manifest.components() == null || manifest.components().size() > ManagedExtensionPackages.COMPONENTS.size()
                    || manifest.components().stream().anyMatch(Objects::isNull)
                    || !ManagedExtensionPackages.COMPONENTS.containsAll(manifest.components())
                    || Set.copyOf(manifest.components()).size() != manifest.components().size()
                    || (manifest.sourceType() == null) != (manifest.sourceRevision() == null)
                    || manifest.sourceType() != null && (!Set.of("git", "github-release", "npm", "directory", "archive",
                            "archive-url", "link", "snapshot").contains(manifest.sourceType())
                    || manifest.sourceRevision().isBlank() || manifest.sourceRevision().length() > 256
                    || manifest.sourceRevision().chars().anyMatch(Character::isISOControl))) {
                throw invalid();
            }
            return manifest;
        } catch (IOException | IllegalArgumentException error) {
            throw invalid();
        }
    }

    public Operation publish(String tenant, String actor, String workspace, String extensionId,
            String digest, String idempotencyKey, Manifest manifest, InputStream archive) throws IOException {
        return publishWithUploader(tenant, actor, workspace, extensionId, digest, idempotencyKey, manifest,
                () -> archives.put(tenant, workspace, digest, archive), null, null);
    }

    private Operation publishWithUploader(String tenant, String actor, String workspace, String extensionId,
            String digest, String idempotencyKey, Manifest manifest, ArchiveUploader uploader,
            ManagedExtensionPackages.StandaloneSkill skill, String permissionDeclarationsJson) throws IOException {
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireDigest(digest);
        if (extensionId != null) {
            requireExecutionAccess(tenant, actor, workspace);
            Package previous = repository.findLatestCatalogPackage(tenant, workspace, extensionId)
                    .orElseThrow(ManagedExtensionPackageService::missing);
            if (previous.source() != null) {
                throw new ManagedAgentException(409, "extension_source_conflict", "Source-bound extensions require a source import.");
            }
            if (!previous.manifest().name().equals(manifest.name())) {
                throw new ManagedAgentException(409, "extension_namespace_conflict", "An update must retain the package namespace.");
            }
        }
        String operationId = operationId(tenant, actor, workspace, "publish", idempotencyKey);
        String id = extensionId == null ? "ext_" + UUID.nameUUIDFromBytes(operationId.getBytes(StandardCharsets.UTF_8)) : extensionId;
        requireId(id);
        String encodedManifest = encode(manifest);
        String requestDigest = DigestUtils.sha256Hex(encode(List.of(id, digest, manifest)));
        Operation operation = repository.preparePublish(tenant, actor, workspace, extensionId, id, digest,
                operationId, requestDigest, encodedManifest, null, skill, false, permissionDeclarationsJson,
                write -> requireAccess(tenant, actor, workspace, write));
        if ("settled".equals(operation.state())) {
            return operation;
        }
        long length = uploader.upload();
        return repository.finishPublish(tenant, actor, workspace, id, digest, operationId, length, operation,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    public Operation operation(String tenant, String actor, String workspace, String operationId) {
        return repository.operation(tenant, actor, workspace, operationId,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    public Operation lookup(String tenant, String actor, String workspace, String kind, String key) {
        ManagedAgentService.validateIdempotencyKey(key);
        if (kind == null || !Set.of("publish", "settings", "source-import").contains(kind)) {
            throw invalid();
        }
        return operation(tenant, actor, workspace, operationId(tenant, actor, workspace, kind, key));
    }

    public Package get(String tenant, String actor, String workspace, String extensionId, long revision, String digest) {
        requireAccess(tenant, actor, workspace, false);
        Package saved = repository.get(tenant, workspace, new Pin(extensionId, revision, digest, null));
        authorizeSource(tenant, actor, workspace, saved);
        return saved;
    }

    public ExtensionArchives.Archive archive(String tenant, String actor, String workspace, String extensionId, long revision,
            String digest) throws IOException {
        Package saved = get(tenant, actor, workspace, extensionId, revision, digest);
        return archives.verify(tenant, workspace, digest, saved.byteLength());
    }

    public Settings settings(String tenant, String actor, String workspace, String extensionId) {
        authorizeExtension(tenant, actor, workspace, extensionId);
        return repository.settings(tenant, actor, workspace, extensionId,
                write -> requireAccess(tenant, actor, workspace, write));
    }

    public Operation saveSettings(String tenant, String actor, String workspace, String extensionId,
            String idempotencyKey, SettingsCommand command) {
        requireAccess(tenant, actor, workspace, true);
        authorizeExtension(tenant, actor, workspace, extensionId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        requireId(extensionId);
        return saveSettings(tenant, actor, workspace, extensionId, idempotencyKey, command,
                access(ImportMode.REQUEST, tenant, actor, workspace));
    }

    private Operation saveSettings(String tenant, String actor, String workspace, String extensionId,
            String idempotencyKey, SettingsCommand command, ExtensionPackageRepository.Access access) {
        if (command == null || command.expectedRevision() < 0 || command.expectedRevision() >= 9_007_199_254_740_991L
                || !ManagedExtensionPackages.validSettings(command.values())) {
            throw invalid();
        }
        byte[] plaintext = encode(new TreeMap<>(command.values())).getBytes(StandardCharsets.UTF_8);
        if (plaintext.length > ManagedExtensionPackages.MAX_SETTINGS_BYTES) {
            throw new ManagedAgentException(413, "extension_settings_too_large",
                    "Extension settings exceed 8 KiB.");
        }
        String operationId = operationId(tenant, actor, workspace, "settings", idempotencyKey);
        String requestDigest = DigestUtils.sha256Hex(encode(List.of(extensionId, command.expectedRevision())));
        return repository.saveSettings(tenant, actor, workspace, extensionId, operationId, requestDigest, command, plaintext, access);
    }

    private void authorizeExtension(String tenant, String actor, String workspace, String extensionId) {
        requireAccess(tenant, actor, workspace, false);
        Package saved = repository.findLatestCatalogPackage(tenant, workspace, extensionId)
                .orElseThrow(ManagedExtensionPackageService::missing);
        authorizeSource(tenant, actor, workspace, saved);
    }

    public ResolvedPackage resolvePin(String tenant, String workspace, Pin pin) throws IOException {
        Package saved = repository.get(tenant, workspace, pin);
        return stagedPin(tenant, workspace, pin, saved);
    }

    @Override
    public PinMetadata resolvePinMetadata(String tenant, String workspace, Pin pin) {
        Package saved = repository.get(tenant, workspace, pin);
        return new PinMetadata(saved, pinSettings(tenant, workspace, pin));
    }

    @Override
    public Map<String, PinMetadata> resolvePinMetadataBatch(
            String tenant, String workspace, List<Pin> pins) {
        if (pins.isEmpty()) {
            return Map.of();
        }
        if (pins.size() == 1) {
            Pin only = pins.getFirst();
            return Map.of(only.extensionId(), resolvePinMetadata(tenant, workspace, only));
        }
        Map<String, Package> descriptors = repository.getAll(tenant, workspace, pins);
        Map<String, Map<String, String>> settings = repository.settingsValuesBatch(tenant, workspace, pins);
        Map<String, PinMetadata> result = new LinkedHashMap<>();
        for (Pin pin : pins) {
            result.put(pin.extensionId(), new PinMetadata(
                    descriptors.get(pin.extensionId()),
                    settings.getOrDefault(pin.extensionId(), Map.of())));
        }
        return result;
    }

    private ResolvedPackage stagedPin(String tenant, String workspace, Pin pin, Package saved) throws IOException {
        var settings = pinSettings(tenant, workspace, pin);
        return new ResolvedPackage(saved, archives.verify(tenant, workspace, pin.packageDigest(), saved.byteLength()), settings);
    }

    private Map<String, String> pinSettings(String tenant, String workspace, Pin pin) {
        return pin.settingsRevision() == null ? Map.of()
                : repository.settingsValues(tenant, workspace, pin.extensionId(), pin.settingsRevision());
    }

    private void requireAccess(String tenant, String actor, String workspace, boolean write) {
        WorkspaceAccess access = workspaces.accessOf(tenant, actor, workspace);
        if (!access.canRead()) {
            throw missing();
        }
        if (write && (!access.atLeast(WorkspaceAccess.OPERATOR)
                || !properties.getExtensions().isEnabled() || !archives.configured()
                || !(properties.getExtensions().getAllowedActors().contains(actor)
                || properties.getExtensions().getAllowedActors().contains("*")))) {
            throw new ManagedAgentException(403, "extension_management_forbidden",
                    "Extension management requires a Workspace operator and deployment permission.");
        }
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException error) {
            throw new IllegalStateException("Cannot encode extension record", error);
        }
    }

    private static String operationId(String tenant, String actor, String workspace, String kind, String key) {
        return "eop_" + ManagedSchemaKeys.key(tenant, actor, workspace, kind, key);
    }

    private static void requireId(String id) {
        if (id == null || !id.matches("ext_[a-f0-9-]{36}")) {
            throw invalid();
        }
    }

    private static void requireDigest(String digest) {
        if (digest == null || !digest.matches("[a-f0-9]{64}")) {
            throw invalid();
        }
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid extension package request.");
    }

    private static ManagedAgentException missing() {
        return new ManagedAgentException(404, "extension_package_not_found", "Extension package was not found.");
    }

    private static void checkImportDeadline(Instant deadline) {
        if (deadline != null && !Instant.now().isBefore(deadline)) {
            throw new ManagedAgentException(504, "extension_import_deadline_exceeded",
                    "Extension source import exceeded the caller deadline.");
        }
    }
}
