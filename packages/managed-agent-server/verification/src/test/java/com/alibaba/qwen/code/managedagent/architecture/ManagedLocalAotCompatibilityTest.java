package com.alibaba.qwen.code.managedagent.architecture;

import com.tngtech.archunit.core.domain.JavaAnnotation;
import com.tngtech.archunit.core.domain.JavaClass;
import com.tngtech.archunit.core.domain.JavaField;
import com.tngtech.archunit.core.domain.JavaMethod;
import com.tngtech.archunit.core.domain.JavaParameter;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.Lazy;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Guards Spring Boot AOT compatibility invariants across compiled production modules.
 *
 * <p>In Spring 6 AOT mode, injecting {@code @Lazy} against a concrete class that is also proxied
 * by Spring AOP/CGLIB (such as {@code @Repository} or {@code @Transactional} beans) collides with
 * the pre-generated {@code $$SpringCGLIB$$0} proxy class at runtime ({@code ClassCastException}
 * during {@code setCallbacks}). Keep {@code @Lazy} injection boundaries on interfaces so lazy
 * resolution proxies use JDK dynamic proxies instead of CGLIB.
 */
class ManagedLocalAotCompatibilityTest {
    private static final List<String> PRODUCTION_MODULES = List.of(
            "contracts",
            "control-plane",
            "runtime-broker",
            "persistence",
            "runtime-http",
            "runtime-host",
            "runtime-local",
            "runtime-external",
            "runtime-ssh",
            "runtime-static",
            "adapters",
            "server",
            "qwen-managed-agent-spring-boot-starter");

    @Test
    void lazyInjectionPointsTargetInterfacesOnly() {
        List<String> violations = new ArrayList<>();
        int[] inspectedLazySites = new int[1];
        for (String module : PRODUCTION_MODULES) {
            var classes = new ClassFileImporter().importPath(Path.of("..", module, "target", "classes"));
            for (JavaClass type : classes) {
                for (JavaField field : type.getFields()) {
                    if (isLazyTrue(field.getAnnotations())) {
                        inspectedLazySites[0]++;
                        if (!field.getRawType().isInterface()) {
                            violations.add(module + " field " + type.getSimpleName() + "#" + field.getName()
                                    + " -> " + field.getRawType().getName());
                        }
                    }
                }
                type.getConstructors().forEach(constructor -> checkParameters(
                        module, type.getSimpleName() + "<init>", constructor.getParameters(),
                        inspectedLazySites, violations));
                for (JavaMethod method : type.getMethods()) {
                    checkParameters(
                            module, type.getSimpleName() + "#" + method.getName(), method.getParameters(),
                            inspectedLazySites, violations);
                }
            }
        }
        assertThat(inspectedLazySites[0])
                .as("expected at least 5 @Lazy injection sites to be inspected across production modules")
                .isGreaterThanOrEqualTo(5);
        assertThat(violations)
                .as("@Lazy injection points must target interfaces to avoid Spring AOT CGLIB proxy collisions")
                .isEmpty();
    }

    private static void checkParameters(
            String module, String owner, List<JavaParameter> parameters,
            int[] inspectedLazySites, List<String> violations) {
        for (JavaParameter parameter : parameters) {
            if (isLazyTrue(parameter.getAnnotations())) {
                inspectedLazySites[0]++;
                if (!parameter.getRawType().isInterface()) {
                    violations.add(module + " parameter " + owner + "[" + parameter.getIndex() + "]"
                            + " -> " + parameter.getRawType().getName());
                }
            }
        }
    }

    private static boolean isLazyTrue(Iterable<? extends JavaAnnotation<?>> annotations) {
        for (JavaAnnotation<?> annotation : annotations) {
            if (Lazy.class.getName().equals(annotation.getRawType().getName())) {
                Object value = annotation.get("value").orElse(Boolean.TRUE);
                return Boolean.TRUE.equals(value);
            }
        }
        return false;
    }
}
