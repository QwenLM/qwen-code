package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.fastjson2.JSON;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

public final class BrokerValues {
    private static final int MAXIMUM_ID_LENGTH = 512;
    private static final Pattern PATH_SAFE_ID = Pattern.compile(
            "[A-Za-z0-9._-]{1," + MAXIMUM_ID_LENGTH + "}");
    private static final Pattern TENANT_ID = Pattern.compile(
            "[A-Za-z0-9._:-]{1,36}");
    private static final int MAXIMUM_DECIMAL_SCALE = 2048;
    // The JDBC codec's reader (fastjson2 2.0.65) refuses a number literal
    // with more digits than this, whatever its scale.
    private static final int MAXIMUM_NUMBER_DIGITS = 10_000;
    private static final BigInteger MAXIMUM_INTEGER_EXCLUSIVE =
            BigInteger.TEN.pow(MAXIMUM_NUMBER_DIGITS);

    private BrokerValues() {
    }

    public static String requireId(String value, String name) {
        if (value == null || value.isEmpty()
                || value.length() > MAXIMUM_ID_LENGTH
                || value.indexOf('\0') >= 0) {
            throw new IllegalArgumentException(name
                    + " must be a bounded non-empty string");
        }
        return value;
    }

    public static boolean isTenantId(String value) {
        return value != null && TENANT_ID.matcher(value).matches();
    }

    public static String requireTenantId(String value, String name) {
        if (!isTenantId(value)) {
            throw new IllegalArgumentException(name
                    + " must match [A-Za-z0-9._:-]{1,36}");
        }
        return value;
    }

    public static String requireBindingId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An operation identity stored in a VARCHAR(128) column. PAD SPACE
     * collations fold trailing spaces, so two distinct ids would compare
     * equal; the boundary refuses them rather than relying on the column to
     * preserve exactness.
     */
    public static String requireOperationId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A child-run identity stored in a VARCHAR(256) column (record_id,
     * child_run_id, execution_call_id, CHILD_RESULT delivery_id). The union
     * mint is {@code hostedPromptKey(<=64) + ":" + callId(<=128)}, so 256
     * covers it with headroom. PAD SPACE collations fold trailing spaces, so
     * two distinct ids would compare equal; the boundary refuses them rather
     * than relying on the column to preserve exactness.
     */
    public static String requireChildRunId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 256 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-256 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A raw model tool-call identity stored in a VARCHAR(128) column
     * (tool_call_id). Known providers mint far shorter ids; 128 is the
     * converged contract bound. PAD SPACE collations fold trailing spaces, so
     * two distinct ids would compare equal; the boundary refuses them rather
     * than relying on the column to preserve exactness.
     */
    public static String requireToolCallId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Runtime instance or lease identity stored in a VARCHAR(128) column
     * (runtime_instance_id, runtime_lease_id). Dynamic placements mint the
     * binding id ({@code <=128}) or a UUID(36); static operator slugs are shorter.
     * PAD SPACE collations fold trailing spaces, so two distinct ids would
     * compare equal; the boundary refuses them rather than relying on the
     * column to preserve exactness.
     */
    public static String requireRuntimeIdentity(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An originating Harness Session identity stored in a VARCHAR(64) column
     * (ma_runtime_session.harness_session_id, ma_tool_execution.harness_session_id,
     * ma_session_head.harness_session_id). MySQL counts code points and H2 counts
     * UTF-16 units, so the UTF-16 length bounds both. PAD SPACE collations fold
     * trailing spaces, so the boundary refuses them rather than relying on the
     * column to preserve exactness.
     */
    public static String requireHarnessSessionId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 64 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-64 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Runtime execution Session identity stored in a VARCHAR(128) column
     * (ma_runtime_session.runtime_session_id, ma_tool_execution.runtime_session_id,
     * ma_storage_owner.runtime_session_id). PAD SPACE collations fold trailing
     * spaces, so the boundary refuses them rather than relying on the column to
     * preserve exactness.
     */
    public static String requireRuntimeSessionId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An idempotency key stored in a VARCHAR(128) column. Unicode is allowed
     * (queue keys are not forced to ASCII); PAD SPACE collations fold trailing
     * spaces, so two distinct keys would compare equal and the boundary refuses
     * them rather than relying on the column to preserve exactness.
     */
    public static String requireIdempotencyKey(String value, String name) {
        return requireIdempotencyKey(value, name, 128);
    }

    /** A Tool reservation joins a 128-character Runtime Session ID and a 128-character call ID with ':'. */
    public static String requireExecutionIdempotencyKey(String value) {
        return requireIdempotencyKey(value, "idempotencyKey", 257);
    }

    private static String requireIdempotencyKey(String value, String name, int maxLength) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > maxLength || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-" + maxLength + " well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Workspace identity stored in a VARCHAR column. PAD SPACE collations
     * fold trailing spaces, so two distinct ids would compare equal; the
     * boundary refuses them rather than relying on the column to preserve
     * exactness. The 512 budget is the global {@link #requireId} bound that
     * RuntimeScope and automation still admit.
     */
    public static String requireWorkspaceId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-512 well-formed characters without trailing spaces");
        }
        return id;
    }

    /** A logical storage identity stored in a VARCHAR(256) column. */
    public static String requireStorageId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 256 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-256 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A short identity stored in a VARCHAR(64) column (agent, schedule,
     * message, pack, lease, query, memory-store, receipt, prompt, turn,
     * event, boot and epoch ids). PAD SPACE collations fold trailing spaces,
     * so two distinct ids would compare equal; the boundary refuses them
     * rather than relying on the column to preserve exactness.
     */
    public static String requireShortId(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 64 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-64 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * A Harness pool instance identity stored in a VARCHAR(128) column
     * (harness_instance_id, claim_instance_id). The pool endpoint boundary
     * admits exactly this charset; PAD SPACE collations fold trailing
     * spaces, so the column boundary refuses anything outside it rather
     * than letting two instances compare equal.
     */
    public static String requireInstanceId(String value, String name) {
        if (value == null || !value.matches("[A-Za-z0-9._:-]{1,128}")) {
            throw new IllegalArgumentException(name
                    + " must match [A-Za-z0-9._:-]{1,128}");
        }
        return value;
    }

    /**
     * A worker claim identity stored in a VARCHAR(128) column (claim,
     * dispatch, lease, builder and operation owners). Production owners are
     * ASCII prefix+UUID mints; an externally supplied owner must stay
     * bounded, well-formed and free of trailing spaces so a PAD SPACE fold
     * can never release another holder's claim.
     */
    public static String requireWorkerOwner(String value, String name) {
        String id = requireId(value, name);
        if (!isWellFormed(id) || id.length() > 128 || id.endsWith(" ")) {
            throw new IllegalArgumentException(name
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
        return id;
    }

    /**
     * An id the worker admits on its provider envelope, where it becomes a
     * file name: ASCII letters, digits, {@code .}, {@code _} and {@code -},
     * never {@code .} and never containing {@code ..}. The Broker releases
     * every Runtime Session through that envelope, so an id the worker would
     * refuse must not be acquired.
     */
    public static String requirePathSafe(String value, String name) {
        if (value == null || !PATH_SAFE_ID.matcher(value).matches()
                || value.equals(".") || value.contains("..")) {
            throw new IllegalArgumentException(name
                    + " must be 1-512 ASCII letters, digits, '.', '_' or '-',"
                    + " without '..'");
        }
        return value;
    }

    /**
     * Text without an unpaired surrogate: the JSON writer turns one into
     * '?', so two identifiers could reach the Runtime as one.
     */
    public static String requireWellFormed(String value, String name) {
        if (!isWellFormed(value)) {
            throw new IllegalArgumentException(name
                    + " must be well-formed text");
        }
        return value;
    }

    /**
     * Whether a value is JSON (maps with string keys, lists, strings,
     * numbers, booleans and null) whose strings and keys are all well-formed
     * text, for the same reason as {@link #requireWellFormed}: a tool input
     * would reach the Runtime, and run, with '?' in place of an unpaired
     * surrogate. Anything else, such as an array or a set the writer would
     * also serialize, answers false.
     */
    public static boolean isWellFormedJson(Object value) {
        if (value instanceof String text) {
            return isWellFormed(text);
        }
        if (value instanceof Map<?, ?> map) {
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!(entry.getKey() instanceof String key)
                        || !isWellFormed(key)
                        || !isWellFormedJson(entry.getValue())) {
                    return false;
                }
            }
            return true;
        }
        if (value instanceof List<?> list) {
            for (Object item : list) {
                if (!isWellFormedJson(item)) {
                    return false;
                }
            }
            return true;
        }
        return value == null || value instanceof Number
                || value instanceof Boolean;
    }

    private static boolean isWellFormed(String value) {
        return value.codePoints().noneMatch(point ->
                point >= Character.MIN_SURROGATE
                        && point <= Character.MAX_SURROGATE);
    }

    public static URI requireOrigin(URI value, String name) {
        if (value == null
                || (!("http".equalsIgnoreCase(value.getScheme()))
                        && !("https".equalsIgnoreCase(value.getScheme())))
                || value.getHost() == null
                || value.getUserInfo() != null
                || value.getQuery() != null
                || value.getFragment() != null
                || !(value.getPath().isEmpty()
                        || "/".equals(value.getPath()))) {
            throw new IllegalArgumentException(name
                    + " must be an HTTP(S) origin");
        }
        return value.resolve("/");
    }

    /**
     * The exact integer a parsed JSON number denotes, of any magnitude, or
     * null. A parsed Double or Float may be rounded and a Short or Byte
     * wrapped, as with 40000000000000001E-16 or 65540S, so neither counts.
     * Under the default parse an integer written with a non-zero exponent,
     * such as 40e-1, can arrive as a Double and is then rejected too. A
     * cursor is validated exactly but never narrowed to a long.
     */
    public static BigDecimal exactInteger(Object value) {
        if (value instanceof Integer || value instanceof Long) {
            return BigDecimal.valueOf(((Number) value).longValue());
        }
        if (value instanceof BigInteger integer) {
            return new BigDecimal(integer);
        }
        if (value instanceof BigDecimal decimal
                && decimal.stripTrailingZeros().scale() <= 0) {
            return decimal;
        }
        return null;
    }

    /**
     * The exact long a parsed JSON integer denotes, or null: an
     * {@link #exactInteger(Object) exact integer} that fits in a long.
     */
    public static Long exactLong(Object value) {
        BigDecimal integer = exactInteger(value);
        if (integer == null) {
            return null;
        }
        try {
            return integer.longValueExact();
        } catch (ArithmeticException exception) {
            // A value beyond a long is not an exact long.
            return null;
        }
    }

    public static Map<String, Object> immutableMap(Map<String, ?> source) {
        Map<String, Object> copy = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : source.entrySet()) {
            if (!(entry.getKey() instanceof String key)) {
                throw new IllegalArgumentException(
                        "map key must be a string");
            }
            copy.put(key, immutableValue(entry.getValue()));
        }
        return Collections.unmodifiableMap(copy);
    }

    private static Object immutableValue(Object value) {
        if (value instanceof Map) {
            @SuppressWarnings("unchecked")
            Map<String, ?> nested = (Map<String, ?>) value;
            return immutableMap(nested);
        }
        if (value instanceof List) {
            List<?> source = (List<?>) value;
            List<Object> copy = new ArrayList<>(source.size());
            for (Object item : source) {
                copy.add(immutableValue(item));
            }
            return Collections.unmodifiableList(copy);
        }
        if (value instanceof Number number && !isJsonFinite(number)) {
            throw new IllegalArgumentException(
                    "JSON number must be finite");
        }
        // The JDBC codec writes BigDecimal in plain form, so the digit
        // count grows with the scale's magnitude on both sides: a scale
        // of -N persists as an N-digit integer literal that the same
        // codec then refuses to read back.
        if (value instanceof BigDecimal decimal
                && (decimal.scale() > MAXIMUM_DECIMAL_SCALE
                        || decimal.scale() < -MAXIMUM_DECIMAL_SCALE)) {
            throw new IllegalArgumentException(
                    "JSON number scale must be within ±"
                            + MAXIMUM_DECIMAL_SCALE);
        }
        // Precision grows the plain form too, so the scale bound alone does
        // not keep a persisted literal inside the reader's digit budget.
        if ((value instanceof BigDecimal decimal
                        && plainDigits(decimal) > MAXIMUM_NUMBER_DIGITS)
                || (value instanceof BigInteger integer
                        && integer.abs().compareTo(
                                MAXIMUM_INTEGER_EXCLUSIVE) >= 0)) {
            throw new IllegalArgumentException(
                    "JSON number must have at most "
                            + MAXIMUM_NUMBER_DIGITS + " digits");
        }
        // Mutable Number subtypes (AtomicLong, adders) would alias caller
        // state into a record, so only immutable JSON scalars pass.
        if (value == null || value instanceof String || value instanceof Boolean
                || value instanceof Byte || value instanceof Short
                || value instanceof Integer || value instanceof Long
                || value instanceof Float || value instanceof Double
                || value instanceof BigInteger || value instanceof BigDecimal) {
            return value;
        }
        throw new IllegalArgumentException("unsupported JSON value");
    }

    // Digits of the plain form: integer digits plus fraction digits, with a
    // leading zero when the magnitude is below one. Called once the scale
    // is known to be within ±MAXIMUM_DECIMAL_SCALE.
    private static long plainDigits(BigDecimal decimal) {
        long precision = decimal.precision();
        long scale = decimal.scale();
        return scale <= 0 ? precision - scale
                : Math.max(precision, scale + 1);
    }

    /**
     * Aborts as soon as the serialized UTF-8 JSON size of {@code value} would
     * exceed {@code maxBytes}, without materializing the full JSON string.
     */
    public static void requireJsonUtf8BytesWithinLimit(Object value,
            int maxBytes, boolean plainBigDecimal, String fieldName) {
        measureJsonUtf8Bytes(value, 0, maxBytes, plainBigDecimal, fieldName);
    }

    private static int measureJsonUtf8Bytes(Object value, int current,
            int maxBytes, boolean plainBigDecimal, String fieldName) {
        if (value == null) {
            return addBytes(current, 4L, maxBytes, fieldName);
        }
        if (value instanceof Boolean flag) {
            return addBytes(current, flag ? 4L : 5L, maxBytes, fieldName);
        }
        if (value instanceof String text) {
            return addJsonStringBytes(text, current, maxBytes, fieldName);
        }
        if (value instanceof BigDecimal decimal) {
            long length = plainBigDecimal
                    ? plainDecimalLength(decimal)
                    : decimal.toString().length();
            return addBytes(current, length, maxBytes, fieldName);
        }
        if (value instanceof BigInteger integer) {
            long minDigits = integer.signum() == 0
                    ? 1L
                    : (long) integer.bitLength() * 30_102L / 100_000L;
            if (minDigits > maxBytes - current) {
                throw new IllegalArgumentException(
                        fieldName + " exceeds " + maxBytes + " UTF-8 bytes");
            }
            return addBytes(current, integer.toString().length(), maxBytes, fieldName);
        }
        if (value instanceof Number number) {
            return addBytes(current, number.toString().length(), maxBytes, fieldName);
        }
        if (value instanceof Map<?, ?> map) {
            int total = addBytes(current, 2L, maxBytes, fieldName);
            boolean first = true;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!first) {
                    total = addBytes(total, 1L, maxBytes, fieldName);
                }
                first = false;
                total = addJsonStringBytes(String.valueOf(entry.getKey()),
                        total, maxBytes, fieldName);
                total = addBytes(total, 1L, maxBytes, fieldName);
                total = measureJsonUtf8Bytes(entry.getValue(),
                        total, maxBytes, plainBigDecimal, fieldName);
            }
            return total;
        }
        if (value instanceof Iterable<?> items) {
            int total = addBytes(current, 2L, maxBytes, fieldName);
            boolean first = true;
            for (Object item : items) {
                if (!first) {
                    total = addBytes(total, 1L, maxBytes, fieldName);
                }
                first = false;
                total = measureJsonUtf8Bytes(item, total, maxBytes,
                        plainBigDecimal, fieldName);
            }
            return total;
        }
        return addJsonStringBytes(String.valueOf(value), current, maxBytes, fieldName);
    }

    private static int addJsonStringBytes(String text, int current,
            int maxBytes, String fieldName) {
        int total = addBytes(current, 2L, maxBytes, fieldName);
        for (int index = 0; index < text.length(); index++) {
            char ch = text.charAt(index);
            int step;
            if (ch == '"' || ch == '\\' || ch == '\b' || ch == '\f'
                    || ch == '\n' || ch == '\r' || ch == '\t') {
                step = 2;
            } else if (ch < 0x20) {
                step = 6;
            } else if (ch < 0x80) {
                step = 1;
            } else if (ch < 0x800) {
                step = 2;
            } else if (Character.isHighSurrogate(ch)
                    && index + 1 < text.length()
                    && Character.isLowSurrogate(text.charAt(index + 1))) {
                index++;
                step = 4;
            } else if (Character.isSurrogate(ch)) {
                step = 1;
            } else {
                step = 3;
            }
            total = addBytes(total, step, maxBytes, fieldName);
        }
        return total;
    }

    private static long plainDecimalLength(BigDecimal decimal) {
        long scale = decimal.scale();
        if (decimal.signum() == 0) {
            return scale <= 0 ? 1L : scale + 2L;
        }
        long precision = decimal.precision();
        long body = scale <= 0
                ? precision - scale
                : Math.max(precision, scale + 1L) + 1L;
        return body + (decimal.signum() < 0 ? 1L : 0L);
    }

    private static int addBytes(int current, long add, int maxBytes,
            String fieldName) {
        if (add > maxBytes - current) {
            throw new IllegalArgumentException(
                    fieldName + " exceeds " + maxBytes + " UTF-8 bytes");
        }
        return current + (int) add;
    }

    // JSON has a single number type, but a persistence round-trip picks Java
    // numeric subtypes by magnitude (a written 1L can read back as Integer).
    // Identity comparison therefore canonicalizes numbers by value so a
    // round-tripped payload still matches the caller's own map.
    public static boolean sameJsonMap(Map<String, Object> first,
            Map<String, Object> second) {
        if (first == second) {
            return true;
        }
        if (first == null || second == null
                || first.size() != second.size()) {
            return false;
        }
        for (Map.Entry<String, Object> entry : first.entrySet()) {
            if (!second.containsKey(entry.getKey())
                    || !sameJsonValue(entry.getValue(),
                            second.get(entry.getKey()))) {
                return false;
            }
        }
        return true;
    }

    private static boolean sameJsonValue(Object first, Object second) {
        if (first == second) {
            return true;
        }
        if (first == null || second == null) {
            return false;
        }
        if (first instanceof Number left && second instanceof Number right) {
            return sameJsonNumber(left, right);
        }
        if (first instanceof Map && second instanceof Map) {
            @SuppressWarnings("unchecked")
            Map<String, Object> left = (Map<String, Object>) first;
            @SuppressWarnings("unchecked")
            Map<String, Object> right = (Map<String, Object>) second;
            return sameJsonMap(left, right);
        }
        if (first instanceof List<?> left && second instanceof List<?> right) {
            if (left.size() != right.size()) {
                return false;
            }
            for (int index = 0; index < left.size(); index++) {
                if (!sameJsonValue(left.get(index), right.get(index))) {
                    return false;
                }
            }
            return true;
        }
        return first.equals(second);
    }

    private static boolean sameJsonNumber(Number first, Number second) {
        if (!isJsonFinite(first) || !isJsonFinite(second)) {
            return first.equals(second);
        }
        return jsonNumber(first).compareTo(jsonNumber(second)) == 0;
    }

    private static BigDecimal jsonNumber(Number value) {
        return new BigDecimal(JSON.toJSONString(value));
    }

    private static boolean isJsonFinite(Number value) {
        return !(value instanceof Double doubleValue
                && !Double.isFinite(doubleValue))
                && !(value instanceof Float floatValue
                        && !Float.isFinite(floatValue));
    }
}
