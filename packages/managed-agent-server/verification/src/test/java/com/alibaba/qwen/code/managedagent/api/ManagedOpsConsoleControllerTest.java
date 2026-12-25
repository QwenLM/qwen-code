package com.alibaba.qwen.code.managedagent.api;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-ops-s5-ui;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.dispatch.enabled=false",
        "qwen.managed-agent.events.enabled=false",
        "server.address=127.0.0.1",
        "qwen.managed-agent.runtime-broker.token=ops-console-secret"
})
class ManagedOpsConsoleControllerTest {
    private static final String BASE = "/internal/managed-ops/v1/ui";
    private static final String TOKEN = "ops-console-secret";

    @Autowired
    private MockMvc mvc;

    @Test
    void consoleAssetsLoadOnLoopbackWithoutBearerAndRejectNonLoopbackWith403() throws Exception {
        for (String path : List.of(BASE, BASE + "/styles.css", BASE + "/app.js")) {
            mvc.perform(get(path))
                    .andExpect(status().isOk());

            mvc.perform(get(path)
                            .with(req -> {
                                req.setRemoteAddr("10.0.0.42");
                                return req;
                            }))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));
        }
    }

    @Test
    void loopbackServesSelfContainedAssetsWithStrictSecurityHeaders() throws Exception {
        MvcResult htmlRes = mvc.perform(get(BASE))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("text/html"))
                .andExpect(header().string("Cache-Control", containsString("no-store")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Referrer-Policy", "no-referrer"))
                .andExpect(header().string("X-Frame-Options", "DENY"))
                .andExpect(header().string("Content-Security-Policy", containsString("default-src 'self'")))
                .andExpect(header().string("Content-Security-Policy", containsString("frame-ancestors 'none'")))
                .andReturn();
        String html = htmlRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(html).contains("/internal/managed-ops/v1/ui/styles.css");
        assertThat(html).contains("/internal/managed-ops/v1/ui/app.js");
        assertThat(html).doesNotContain("http://");
        assertThat(html).doesNotContain("https://");
        assertThat(html).doesNotContain(TOKEN);

        MvcResult cssRes = mvc.perform(get(BASE + "/styles.css"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("text/css"))
                .andExpect(header().string("Cache-Control", containsString("no-store")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn();
        String css = cssRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(css).contains(".ops-shell");
        assertThat(css).contains("--on-purple");
        assertThat(css).doesNotContain("http://");
        assertThat(css).doesNotContain("https://");

        MvcResult jsRes = mvc.perform(get(BASE + "/app.js"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("application/javascript"))
                .andExpect(header().string("Cache-Control", containsString("no-store")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn();
        String js = jsRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(js).contains("/internal/managed-ops/v1");
        assertThat(js).contains("/cluster/summary");
        assertThat(js).contains("/harness/fleet");
        assertThat(js).contains(":drain");
        assertThat(js).contains("/recovery/inbox");
        assertThat(js).contains("/tenants/top");
        assertThat(js).contains("/throttle");
        assertThat(js).contains("/queues/summary");
        assertThat(js).contains("operator-recovery inspect ");
        assertThat(js).doesNotContain("workspace-recovery inspect ");
        assertThat(js).doesNotContain("localStorage");
        assertThat(js).doesNotContain("document.cookie");
        assertThat(js).doesNotContain("style=\"");
        assertThat(js).doesNotContain(TOKEN);
    }

    @Test
    void consoleThemeRulesKeepWcagAaContrastForPrimaryAndPurplePills() throws Exception {
        String css = mvc.perform(get(BASE + "/styles.css"))
                .andExpect(status().isOk())
                .andReturn()
                .getResponse()
                .getContentAsString(StandardCharsets.UTF_8);
        Map<String, String> dark = themeTokens(css, ":root");
        Map<String, String> light = themeTokens(css, "html[data-theme='light']");
        assertRuleContrast(css, dark, ".ops-btn-primary");
        assertRuleContrast(css, dark, ".ops-pill-purple");
        assertRuleContrast(css, light, ".ops-btn-primary");
        assertRuleContrast(css, light, ".ops-pill-purple");
    }

    private static void assertRuleContrast(
            String css, Map<String, String> tokens, String selector) {
        String background = resolveColor(ruleDeclaration(css, selector, "background"), tokens);
        String foreground = resolveColor(ruleDeclaration(css, selector, "color"), tokens);
        assertThat(background).as("%s background", selector).isNotNull();
        assertThat(foreground).as("%s color", selector).isNotNull();
        assertThat(contrastRatio(background, foreground))
                .as("%s contrast", selector)
                .isGreaterThanOrEqualTo(4.5);
    }

    private static Map<String, String> themeTokens(String css, String selector) {
        Matcher block = Pattern.compile(
                        "(?s)" + Pattern.quote(selector) + "\\s*\\{([^}]*)}")
                .matcher(css);
        assertThat(block.find()).as("theme block %s", selector).isTrue();
        Map<String, String> tokens = new LinkedHashMap<>();
        Matcher token = Pattern.compile("(--[a-z0-9-]+)\\s*:\\s*([^;]+);")
                .matcher(block.group(1));
        while (token.find()) {
            tokens.put(token.group(1), token.group(2).trim());
        }
        return tokens;
    }

    private static String ruleDeclaration(String css, String selector, String property) {
        Matcher block = Pattern.compile(
                        "(?s)" + Pattern.quote(selector) + "\\s*\\{([^}]*)}")
                .matcher(css);
        if (!block.find()) {
            return null;
        }
        Matcher declaration = Pattern.compile(
                        "(?m)(?:^|;)\\s*" + Pattern.quote(property) + "\\s*:\\s*([^;]+);")
                .matcher(block.group(1));
        return declaration.find() ? declaration.group(1).trim() : null;
    }

    private static String resolveColor(String value, Map<String, String> tokens) {
        if (value == null) {
            return null;
        }
        Matcher variable = Pattern.compile("var\\((--[a-z0-9-]+)\\)").matcher(value);
        return variable.matches() ? tokens.get(variable.group(1)) : value.trim();
    }

    private static double contrastRatio(String first, String second) {
        double lighter = Math.max(relativeLuminance(first), relativeLuminance(second));
        double darker = Math.min(relativeLuminance(first), relativeLuminance(second));
        return (lighter + 0.05) / (darker + 0.05);
    }

    private static double relativeLuminance(String hex) {
        String value = hex.startsWith("#") ? hex.substring(1) : hex;
        if (value.length() == 3) {
            value = "" + value.charAt(0) + value.charAt(0)
                    + value.charAt(1) + value.charAt(1)
                    + value.charAt(2) + value.charAt(2);
        }
        int rgb = Integer.parseInt(value, 16);
        double[] channels = {
                ((rgb >> 16) & 255) / 255.0,
                ((rgb >> 8) & 255) / 255.0,
                (rgb & 255) / 255.0
        };
        double[] weights = {0.2126, 0.7152, 0.0722};
        double luminance = 0.0;
        for (int i = 0; i < channels.length; i++) {
            double channel = channels[i];
            double linear = channel <= 0.03928
                    ? channel / 12.92
                    : Math.pow((channel + 0.055) / 1.055, 2.4);
            luminance += weights[i] * linear;
        }
        return luminance;
    }
}
