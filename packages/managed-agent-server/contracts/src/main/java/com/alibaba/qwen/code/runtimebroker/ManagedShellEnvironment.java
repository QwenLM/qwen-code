package com.alibaba.qwen.code.runtimebroker;

import com.fasterxml.jackson.databind.JsonNode;

import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Pattern;

/**
 * The host-supplied environment of a Managed Session's Shell children. A string sets the
 * variable, null removes it from the child. {@code managed-shell-environment.ts} in
 * packages/core applies the same rule; both sides replay
 * {@code managed-shell-environment-v1.fixtures.json}. No message contains a value.
 */
public final class ManagedShellEnvironment {
    /** The private Shell and Monitor input field that carries the environment. */
    public static final String FIELD = "managedEnvironment";
    /** The Worker request field that says the input carries an environment. */
    public static final String REQUEST_MARKER = "shellEnvironment";
    public static final String UNSUPPORTED_BY_WORKER = "shell_environment_unsupported";
    public static final int MAX_KEYS = 32;
    private static final int MAX_KEY_LENGTH = 128;
    private static final int MAX_VALUE_BYTES = 1024;
    private static final int MAX_TOTAL_BYTES = 8192;
    private static final Pattern NAME = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*");
    private static final Pattern SECRET = Pattern.compile("(?:.*_)?(?:API_KEY|ACCESS_KEY|ACCESS_KEY_ID|SECRET_KEY"
            + "|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL"
            + "|CREDENTIALS|BEARER)");
    private static final List<String> RESERVED_PREFIXES =
            List.of("QWEN_", "LD_", "DYLD_", "BASH_", "GIT_", "NPM_CONFIG_");
    private static final Set<String> RESERVED = Set.of(
            // Owned by the shell or the runtime.
            "PATH", "HOME", "USERPROFILE", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TMPDIR", "TMP", "TEMP",
            "TERM", "PAGER", "ENV", "IFS", "CDPATH", "SHELLOPTS", "BASHOPTS", "PS1", "PS2", "PS4", "PROMPT_COMMAND",
            "ZDOTDIR", "TRACEPARENT", "TRACESTATE", "CLAUDE_PLUGIN_ROOT", "EXTENSIONPATH",
            // Load code into, or redirect, a program that the child starts.
            "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "BUN_OPTIONS", "OPENSSL_CONF", "GCONV_PATH",
            "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONDONTWRITEBYTECODE", "PERL5LIB", "PERL5OPT",
            "RUBYLIB", "RUBYOPT", "CLASSPATH", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS");

    private ManagedShellEnvironment() { }

    public static boolean isKey(String key) {
        String upper = key.toUpperCase(Locale.ROOT);
        return key.length() <= MAX_KEY_LENGTH && NAME.matcher(key).matches() && !RESERVED.contains(upper)
                && RESERVED_PREFIXES.stream().noneMatch(upper::startsWith) && !SECRET.matcher(upper).matches();
    }

    /** The operator's names, or a refusal to start with a name that no host may set. */
    public static Set<String> allowlist(Collection<String> names) {
        if (names.size() > MAX_KEYS || !names.stream().allMatch(ManagedShellEnvironment::isKey)) {
            throw new IllegalArgumentException("qwen.managed-agent.shell-environment-keys accepts at most " + MAX_KEYS
                    + " names, and none that the runtime, a loader or a credential uses: " + names);
        }
        return Set.copyOf(names);
    }

    /** Parses untrusted input into a map sorted by name; a null value stays in it. */
    public static Map<String, String> parse(JsonNode value) {
        if (value == null || !value.isObject()) {
            throw new IllegalArgumentException("The Shell environment is invalid.");
        }
        Map<String, String> result = new TreeMap<>();
        value.fields().forEachRemaining(entry -> {
            if (!isKey(entry.getKey())) {
                throw new IllegalArgumentException("The Shell environment has a refused name.");
            }
            JsonNode item = entry.getValue();
            if (!item.isNull() && !item.isTextual()) {
                throw new IllegalArgumentException("The Shell environment value of " + entry.getKey() + " is invalid.");
            }
            result.put(entry.getKey(), item.textValue());
        });
        requireLimits(result);
        return Collections.unmodifiableMap(result);
    }

    public static void requireLimits(Map<String, String> environment) {
        int total = 0;
        for (Map.Entry<String, String> entry : environment.entrySet()) {
            String value = entry.getValue();
            // A removal adds nothing: the number and length of names bound it.
            if (value == null) {
                continue;
            }
            int bytes = value.getBytes(StandardCharsets.UTF_8).length;
            if (bytes > MAX_VALUE_BYTES || value.codePoints().anyMatch(point ->
                    Character.getType(point) == Character.CONTROL || Character.getType(point) == Character.SURROGATE)) {
                throw new IllegalArgumentException("The Shell environment value of " + entry.getKey() + " is invalid.");
            }
            total += entry.getKey().length() + bytes;
        }
        if (environment.size() > MAX_KEYS || total > MAX_TOTAL_BYTES) {
            throw new IllegalArgumentException("The Shell environment is too large.");
        }
    }
}
