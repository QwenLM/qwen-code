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
    /** A Worker that knows the field sends this header with each answer to a tool request. */
    public static final String WORKER_HEADER = "X-Qwen-Managed-Shell-Environment";
    public static final String UNSUPPORTED_BY_WORKER = "shell_environment_unsupported";
    public static final int MAX_KEYS = 32;
    private static final int MAX_KEY_LENGTH = 128;
    private static final int MAX_VALUE_BYTES = 1024;
    private static final int MAX_TOTAL_BYTES = 8192;
    private static final Pattern NAME = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*");
    private static final Pattern REFUSED_SUFFIX = Pattern.compile("(?:.*_)?(?:API_KEY|ACCESS_KEY|ACCESS_KEY_ID"
            + "|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SECRET|TOKEN|PASSWORD|PASSWD"
            + "|CREDENTIAL|CREDENTIALS|BEARER|CA_BUNDLE|CA_CERTS|ASKPASS)");
    private static final List<String> RESERVED_PREFIXES = List.of(
            "QWEN_", "LD_", "DYLD_", "BASH_", "GIT_", "NPM_CONFIG_", "OPENSSL_", "PIP_", "CURL_", "XDG_", "LUA_",
            "NODE_GYP_", "DOTNET_", "CORECLR_");
    private static final Set<String> RESERVED = Set.of(
            // Owned by the shell or the runtime.
            "PATH", "HOME", "USERPROFILE", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TMPDIR", "TMP", "TEMP",
            "TERM", "ENV", "IFS", "CDPATH", "SHELLOPTS", "BASHOPTS", "PS0", "PS1", "PS2", "PS4", "PROMPT_COMMAND",
            "ZDOTDIR", "FPATH", "HISTFILE", "INPUTRC", "SANDBOX", "SANDBOX_ENFORCEMENT", "TRACEPARENT", "TRACESTATE",
            "CLAUDE_PLUGIN_ROOT", "EXTENSIONPATH",
            // Not an ordinary property in the Worker: assigning it would lose the value.
            "__PROTO__",
            // Exec redirects: pagers, editors, browser, askpass, preprocessors.
            "PAGER", "MANPAGER", "EDITOR", "VISUAL", "BROWSER", "FCEDIT", "SUDO_EDITOR", "SSH_ASKPASS",
            "SUDO_ASKPASS", "LESSOPEN", "LESSCLOSE", "VIMINIT", "EXINIT", "GVIMINIT",
            // TLS trust anchors and client/tool configuration redirects.
            "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_SYSTEM_CA", "DENO_CERT",
            "DENO_TLS_CA_STORE", "SSL_CERT_DIR", "SSL_CERT_FILE", "SSLKEYLOGFILE", "SSL_KEYLOG_FILE",
            "REQUESTS_CA_BUNDLE", "AWS_CA_BUNDLE", "BOTO_CA_BUNDLE", "CARGO_HTTP_CAINFO", "CARGO_HTTP_CHECK_REVOKE",
            "CONDA_SSL_VERIFY", "HEX_CACERTS_PATH", "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
            "CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE", "WGETRC", "NETRC", "GNUPGHOME", "UV_CONFIG_FILE", "UV_NATIVE_TLS",
            "UV_INSECURE_HOST", "UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "UV_DEFAULT_INDEX", "UV_PYTHON",
            "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "CONDARC", "KUBECONFIG", "DOCKER_CONFIG",
            "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_HOST", "SSH_AUTH_SOCK",
            // Load code into a program, select an interpreter, or inject build options.
            "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE", "BUN_OPTIONS",
            "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH", "HOSTALIASES", "RES_OPTIONS", "NLSPATH", "LIBPATH",
            "SHLIB_PATH", "MAKEFLAGS", "GNUMAKEFLAGS", "MFLAGS", "CMAKE_TOOLCHAIN_FILE", "PKG_CONFIG",
            "PKG_CONFIG_PATH", "AWKPATH", "GAWKPATH", "PYTHON", "PYTHON3", "PYTHONPATH", "PYTHONHOME",
            "PYTHONSTARTUP", "PYTHONUSERBASE", "PYTHONEXECUTABLE", "PYTHONBREAKPOINT", "PYTHONINSPECT",
            "PYTHONPLATLIBDIR", "PYTHONDONTWRITEBYTECODE", "CLASSPATH", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS",
            "_JAVA_OPTIONS", "JAVA_OPTS", "JVM_OPTS", "JAVA_HOME", "MAVEN_OPTS", "MAVEN_ARGS", "GRADLE_OPTS",
            "GRADLE_USER_HOME", "ANT_OPTS", "SBT_OPTS", "GROOVY_OPTS", "JRUBY_OPTS", "PERL5LIB", "PERLLIB",
            "PERL5OPT", "PERLOPT", "PERL5DB", "PERL_MB_OPT", "PERL_MM_OPT", "RUBYLIB", "RUBYOPT", "RUBYPATH",
            "GEM_HOME", "GEM_PATH", "BUNDLE_GEMFILE", "BUNDLE_APP_CONFIG", "GOENV", "GOFLAGS", "GOROOT", "GOPATH",
            "GOBIN", "GOMODCACHE", "GOPROXY", "GONOSUMDB", "GOSUMDB", "RUSTC", "RUSTC_WRAPPER",
            "RUSTC_WORKSPACE_WRAPPER", "RUSTFLAGS", "CARGO_BUILD_RUSTC", "CARGO_BUILD_RUSTC_WRAPPER", "CARGO_HOME",
            "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "COR_PROFILER", "COR_PROFILER_PATH", "COR_ENABLE_PROFILING", "PHPRC",
            "PHP_INI_SCAN_DIR", "R_PROFILE", "R_PROFILE_USER", "R_ENVIRON", "R_ENVIRON_USER", "R_LIBS", "R_LIBS_USER",
            "R_LIBS_SITE", "TCLLIBPATH");

    private ManagedShellEnvironment() { }

    public static boolean isKey(String key) {
        String upper = key.toUpperCase(Locale.ROOT);
        return key.length() <= MAX_KEY_LENGTH && NAME.matcher(key).matches() && !RESERVED.contains(upper)
                && RESERVED_PREFIXES.stream().noneMatch(upper::startsWith)
                && !REFUSED_SUFFIX.matcher(upper).matches();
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
