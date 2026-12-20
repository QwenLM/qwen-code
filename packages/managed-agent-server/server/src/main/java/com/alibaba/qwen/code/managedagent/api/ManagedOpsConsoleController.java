package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Objects;

/**
 * Internal-only platform fleet operations console UI (Surface B, {@code /internal/managed-ops/v1/ui}).
 * Static shell assets require the internal loopback listener so a browser can load the token prompt;
 * every data and mutation endpoint still requires {@link OperatorCredential}. Completely decoupled
 * from the public tenant Web Shell bundle.
 */
@RestController
@RequestMapping("/internal/managed-ops/v1/ui")
public final class ManagedOpsConsoleController {
    private static final String CSP =
            "default-src 'self'; script-src 'self'; style-src 'self'; "
                    + "connect-src 'self'; img-src 'self' data:; object-src 'none'; "
                    + "base-uri 'none'; frame-ancestors 'none'";
    private static final MediaType TEXT_HTML_UTF8 =
            new MediaType("text", "html", StandardCharsets.UTF_8);
    private static final MediaType TEXT_CSS_UTF8 =
            new MediaType("text", "css", StandardCharsets.UTF_8);
    private static final MediaType APPLICATION_JS_UTF8 =
            new MediaType("application", "javascript", StandardCharsets.UTF_8);

    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final String indexHtml;
    private final String stylesCss;
    private final String appJs;

    public ManagedOpsConsoleController(ManagedAgentProperties properties, ServerProperties server) {
        this.properties = Objects.requireNonNull(properties, "properties");
        this.server = Objects.requireNonNull(server, "server");
        this.indexHtml = loadAsset("ops-console/index.html");
        this.stylesCss = loadAsset("ops-console/styles.css");
        this.appJs = loadAsset("ops-console/app.js");
    }

    @GetMapping
    public ResponseEntity<String> index(HttpServletRequest request) {
        OperatorCredential.requireLoopback(request, properties, server);
        return securedAsset(TEXT_HTML_UTF8, indexHtml);
    }

    @GetMapping("/styles.css")
    public ResponseEntity<String> styles(HttpServletRequest request) {
        OperatorCredential.requireLoopback(request, properties, server);
        return securedAsset(TEXT_CSS_UTF8, stylesCss);
    }

    @GetMapping("/app.js")
    public ResponseEntity<String> script(HttpServletRequest request) {
        OperatorCredential.requireLoopback(request, properties, server);
        return securedAsset(APPLICATION_JS_UTF8, appJs);
    }

    private static ResponseEntity<String> securedAsset(MediaType contentType, String body) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .contentType(contentType)
                .header("Content-Security-Policy", CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .header("X-Frame-Options", "DENY")
                .header(HttpHeaders.PRAGMA, "no-cache")
                .body(body);
    }

    private static String loadAsset(String classpathLocation) {
        ClassPathResource resource = new ClassPathResource(classpathLocation);
        try {
            return resource.getContentAsString(StandardCharsets.UTF_8);
        } catch (IOException ex) {
            throw new IllegalStateException("Missing internal ops console asset: " + classpathLocation, ex);
        }
    }
}
