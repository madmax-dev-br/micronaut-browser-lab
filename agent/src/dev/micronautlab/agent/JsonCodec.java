package dev.micronautlab.agent;

import java.lang.reflect.*;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URI;
import java.net.URL;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.*;
import java.util.stream.Stream;

/**
 * Zero-dependency JSON parser, serializer, and Java type coercer for Java 17+.
 */
public final class JsonCodec {
    private JsonCodec() {}

    public static Object parse(String text) {
        if (text == null) return null;
        String trimmed = text.trim();
        if (trimmed.isEmpty()) return null;
        Parser p = new Parser(trimmed);
        Object val = p.parseValue();
        p.skipWs();
        if (p.pos != p.len) {
            throw new IllegalArgumentException("Unexpected trailing JSON characters at position " + p.pos);
        }
        return val;
    }

    public static String stringify(Object obj) {
        StringBuilder sb = new StringBuilder(128);
        writeJson(obj, sb, 0);
        return sb.toString();
    }

    private static void writeJson(Object obj, StringBuilder sb, int depth) {
        if (depth > 32) {
            sb.append("null");
            return;
        }
        if (obj == null) {
            sb.append("null");
        } else if (obj instanceof Boolean b) {
            sb.append(b ? "true" : "false");
        } else if (obj instanceof Number n) {
            double d = n.doubleValue();
            if (Double.isNaN(d) || Double.isInfinite(d)) {
                sb.append("null");
            } else {
                sb.append(n);
            }
        } else if (obj instanceof CharSequence cs) {
            quote(cs.toString(), sb);
        } else if (obj instanceof Character c) {
            quote(String.valueOf(c), sb);
        } else if (obj instanceof Map<?, ?> map) {
            sb.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> e : map.entrySet()) {
                if (!first) sb.append(',');
                first = false;
                quote(String.valueOf(e.getKey()), sb);
                sb.append(':');
                writeJson(e.getValue(), sb, depth + 1);
            }
            sb.append('}');
        } else if (obj instanceof Iterable<?> it) {
            sb.append('[');
            boolean first = true;
            for (Object item : it) {
                if (!first) sb.append(',');
                first = false;
                writeJson(item, sb, depth + 1);
            }
            sb.append(']');
        } else if (obj.getClass().isArray()) {
            sb.append('[');
            int len = Array.getLength(obj);
            for (int i = 0; i < len; i++) {
                if (i > 0) sb.append(',');
                writeJson(Array.get(obj, i), sb, depth + 1);
            }
            sb.append(']');
        } else {
            quote(String.valueOf(obj), sb);
        }
    }

    public static void quote(String s, StringBuilder sb) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        sb.append('"');
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    public static Object coerce(Object jsonVal, Type targetType) {
        if (targetType == null || targetType == Object.class) return jsonVal;
        if (targetType == void.class || targetType == Void.class) return null;

        Class<?> raw = rawClass(targetType);

        if (raw == Optional.class) {
            if (jsonVal == null) return Optional.empty();
            Type inner = typeArg(targetType, 0);
            return Optional.ofNullable(coerce(jsonVal, inner));
        }

        if (jsonVal == null) {
            return defaultValue(raw);
        }

        if (raw == String.class || raw == CharSequence.class) {
            return String.valueOf(jsonVal);
        }
        if (raw == boolean.class || raw == Boolean.class) {
            if (jsonVal instanceof Boolean b) return b;
            if (jsonVal instanceof Number n) return n.doubleValue() != 0;
            return Boolean.parseBoolean(String.valueOf(jsonVal));
        }
        if (raw == byte.class || raw == Byte.class) {
            return toNumber(jsonVal).byteValue();
        }
        if (raw == short.class || raw == Short.class) {
            return toNumber(jsonVal).shortValue();
        }
        if (raw == int.class || raw == Integer.class) {
            return toNumber(jsonVal).intValue();
        }
        if (raw == long.class || raw == Long.class) {
            return toNumber(jsonVal).longValue();
        }
        if (raw == float.class || raw == Float.class) {
            return toNumber(jsonVal).floatValue();
        }
        if (raw == double.class || raw == Double.class) {
            return toNumber(jsonVal).doubleValue();
        }
        if (raw == char.class || raw == Character.class) {
            String s = String.valueOf(jsonVal);
            return s.isEmpty() ? '\0' : s.charAt(0);
        }
        if (raw == BigDecimal.class) {
            return new BigDecimal(String.valueOf(jsonVal));
        }
        if (raw == BigInteger.class) {
            return new BigInteger(String.valueOf(jsonVal));
        }
        if (raw == UUID.class) {
            return UUID.fromString(String.valueOf(jsonVal));
        }
        if (raw == Instant.class) {
            return Instant.parse(String.valueOf(jsonVal));
        }
        if (raw == LocalDate.class) {
            return LocalDate.parse(String.valueOf(jsonVal));
        }
        if (raw == LocalDateTime.class) {
            return LocalDateTime.parse(String.valueOf(jsonVal));
        }
        if (raw == URI.class) {
            return URI.create(String.valueOf(jsonVal));
        }
        if (raw == URL.class) {
            try { return URI.create(String.valueOf(jsonVal)).toURL(); }
            catch (Exception e) { throw new IllegalArgumentException(e); }
        }
        if (raw.isEnum()) {
            return Enum.valueOf((Class<Enum>) raw, String.valueOf(jsonVal));
        }

        if (raw.isArray()) {
            Class<?> comp = raw.getComponentType();
            List<?> list = jsonVal instanceof List<?> l ? l : List.of(jsonVal);
            Object arr = Array.newInstance(comp, list.size());
            for (int i = 0; i < list.size(); i++) {
                Array.set(arr, i, coerce(list.get(i), comp));
            }
            return arr;
        }

        if (List.class.isAssignableFrom(raw) || raw == Collection.class || raw == Iterable.class) {
            Type elemType = typeArg(targetType, 0);
            List<Object> out = new ArrayList<>();
            if (jsonVal instanceof List<?> l) {
                for (Object item : l) out.add(coerce(item, elemType));
            } else {
                out.add(coerce(jsonVal, elemType));
            }
            return out;
        }

        if (Set.class.isAssignableFrom(raw)) {
            Type elemType = typeArg(targetType, 0);
            Set<Object> out = new LinkedHashSet<>();
            if (jsonVal instanceof List<?> l) {
                for (Object item : l) out.add(coerce(item, elemType));
            } else {
                out.add(coerce(jsonVal, elemType));
            }
            return out;
        }

        if (Stream.class.isAssignableFrom(raw)) {
            Type elemType = typeArg(targetType, 0);
            List<Object> out = new ArrayList<>();
            if (jsonVal instanceof List<?> l) {
                for (Object item : l) out.add(coerce(item, elemType));
            } else {
                out.add(coerce(jsonVal, elemType));
            }
            return out.stream();
        }

        if (Map.class.isAssignableFrom(raw)) {
            Type keyType = typeArg(targetType, 0);
            Type valType = typeArg(targetType, 1);
            Map<Object, Object> out = new LinkedHashMap<>();
            if (jsonVal instanceof Map<?, ?> m) {
                for (Map.Entry<?, ?> e : m.entrySet()) {
                    Object k = keyType == null || keyType == Object.class ? e.getKey() : coerce(e.getKey(), keyType);
                    Object v = valType == null || valType == Object.class ? e.getValue() : coerce(e.getValue(), valType);
                    out.put(k, v);
                }
            }
            return out;
        }

        if (raw.isInstance(jsonVal)) {
            return jsonVal;
        }

        // Java Record instantiation
        if (raw.isRecord() && jsonVal instanceof Map<?, ?> map) {
            return instantiateRecord(raw, map);
        }

        // POJO / JavaBean instantiation
        if (jsonVal instanceof Map<?, ?> map) {
            return instantiatePojo(raw, map);
        }

        return jsonVal;
    }

    private static Object instantiateRecord(Class<?> recordClass, Map<?, ?> map) {
        try {
            RecordComponent[] comps = recordClass.getRecordComponents();
            Class<?>[] paramTypes = new Class<?>[comps.length];
            Object[] args = new Object[comps.length];
            for (int i = 0; i < comps.length; i++) {
                paramTypes[i] = comps[i].getType();
                Object rawVal = map.get(comps[i].getName());
                args[i] = coerce(rawVal, comps[i].getGenericType());
            }
            Constructor<?> ctor = recordClass.getDeclaredConstructor(paramTypes);
            ctor.setAccessible(true);
            return ctor.newInstance(args);
        } catch (Exception e) {
            throw new RuntimeException("Failed to coerce JSON into record " + recordClass.getName() + ": " + e.getMessage(), e);
        }
    }

    private static Object instantiatePojo(Class<?> cls, Map<?, ?> map) {
        try {
            Constructor<?> noArg = null;
            for (Constructor<?> c : cls.getDeclaredConstructors()) {
                if (c.getParameterCount() == 0) {
                    noArg = c;
                    break;
                }
            }
            if (noArg != null) {
                noArg.setAccessible(true);
                Object inst = noArg.newInstance();
                applyMapToBean(inst, cls, map);
                return inst;
            }
            // Try matching constructor by parameter names if compiled with -parameters
            Constructor<?> best = null;
            for (Constructor<?> c : cls.getDeclaredConstructors()) {
                if (best == null || c.getParameterCount() > best.getParameterCount()) {
                    best = c;
                }
            }
            if (best != null) {
                best.setAccessible(true);
                Parameter[] params = best.getParameters();
                Type[] gTypes = best.getGenericParameterTypes();
                Object[] args = new Object[params.length];
                for (int i = 0; i < params.length; i++) {
                    Object rawVal = map.get(params[i].getName());
                    args[i] = coerce(rawVal, gTypes[i]);
                }
                return best.newInstance(args);
            }
        } catch (Exception e) {
            throw new RuntimeException("Failed to coerce JSON into " + cls.getName() + ": " + e.getMessage(), e);
        }
        return null;
    }

    private static void applyMapToBean(Object inst, Class<?> cls, Map<?, ?> map) throws Exception {
        Map<String, Method> setters = new HashMap<>();
        for (Method m : cls.getMethods()) {
            if (m.getParameterCount() == 1 && m.getName().startsWith("set") && m.getName().length() > 3) {
                String prop = Character.toLowerCase(m.getName().charAt(3)) + m.getName().substring(4);
                setters.put(prop, m);
            }
        }
        for (Map.Entry<?, ?> e : map.entrySet()) {
            String key = String.valueOf(e.getKey());
            Method setter = setters.get(key);
            if (setter != null) {
                setter.invoke(inst, coerce(e.getValue(), setter.getGenericParameterTypes()[0]));
                continue;
            }
            Field f = findField(cls, key);
            if (f != null && !Modifier.isStatic(f.getModifiers())) {
                f.setAccessible(true);
                f.set(inst, coerce(e.getValue(), f.getGenericType()));
            }
        }
    }

    private static Field findField(Class<?> cls, String name) {
        for (Class<?> cur = cls; cur != null && cur != Object.class; cur = cur.getSuperclass()) {
            try { return cur.getDeclaredField(name); } catch (NoSuchFieldException ignored) {}
        }
        return null;
    }

    public static Object defaultValue(Class<?> raw) {
        if (raw == null || !raw.isPrimitive()) return null;
        if (raw == boolean.class) return Boolean.FALSE;
        if (raw == byte.class) return (byte) 0;
        if (raw == short.class) return (short) 0;
        if (raw == char.class) return '\0';
        if (raw == int.class) return 0;
        if (raw == long.class) return 0L;
        if (raw == float.class) return 0.0f;
        if (raw == double.class) return 0.0d;
        return null;
    }

    private static Number toNumber(Object val) {
        if (val instanceof Number n) return n;
        String s = String.valueOf(val).trim();
        if (s.contains(".") || s.contains("e") || s.contains("E")) {
            return Double.parseDouble(s);
        }
        return Long.parseLong(s);
    }

    public static Class<?> rawClass(Type type) {
        if (type instanceof Class<?> c) return c;
        if (type instanceof ParameterizedType pt && pt.getRawType() instanceof Class<?> c) return c;
        if (type instanceof GenericArrayType gat) {
            Class<?> comp = rawClass(gat.getGenericComponentType());
            return Array.newInstance(comp, 0).getClass();
        }
        if (type instanceof TypeVariable<?> tv && tv.getBounds().length > 0) {
            return rawClass(tv.getBounds()[0]);
        }
        if (type instanceof WildcardType wt && wt.getUpperBounds().length > 0) {
            return rawClass(wt.getUpperBounds()[0]);
        }
        return Object.class;
    }

    private static Type typeArg(Type type, int index) {
        if (type instanceof ParameterizedType pt) {
            Type[] args = pt.getActualTypeArguments();
            if (index < args.length) return args[index];
        }
        return Object.class;
    }

    private static final class Parser {
        final String s;
        final int len;
        int pos = 0;

        Parser(String s) {
            this.s = s;
            this.len = s.length();
        }

        void skipWs() {
            while (pos < len) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }

        Object parseValue() {
            skipWs();
            if (pos >= len) throw new IllegalArgumentException("Unexpected end of JSON");
            char c = s.charAt(pos);
            return switch (c) {
                case '{' -> parseObject();
                case '[' -> parseArray();
                case '"' -> parseString();
                case 't' -> parseLiteral("true", Boolean.TRUE);
                case 'f' -> parseLiteral("false", Boolean.FALSE);
                case 'n' -> parseLiteral("null", null);
                default -> {
                    if (c == '-' || (c >= '0' && c <= '9')) yield parseNumber();
                    throw new IllegalArgumentException("Unexpected JSON char '" + c + "' at " + pos);
                }
            };
        }

        private Object parseLiteral(String lit, Object val) {
            if (s.startsWith(lit, pos)) {
                pos += lit.length();
                return val;
            }
            throw new IllegalArgumentException("Expected '" + lit + "' at " + pos);
        }

        private Map<String, Object> parseObject() {
            pos++; // '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (pos < len && s.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (pos < len) {
                skipWs();
                if (pos >= len || s.charAt(pos) != '"') {
                    throw new IllegalArgumentException("Expected string key at " + pos);
                }
                String key = parseString();
                skipWs();
                if (pos >= len || s.charAt(pos) != ':') {
                    throw new IllegalArgumentException("Expected ':' at " + pos);
                }
                pos++;
                Object val = parseValue();
                map.put(key, val);
                skipWs();
                if (pos < len && s.charAt(pos) == ',') {
                    pos++;
                    continue;
                }
                if (pos < len && s.charAt(pos) == '}') {
                    pos++;
                    return map;
                }
                throw new IllegalArgumentException("Expected ',' or '}' at " + pos);
            }
            throw new IllegalArgumentException("Unterminated JSON object");
        }

        private List<Object> parseArray() {
            pos++; // '['
            List<Object> list = new ArrayList<>();
            skipWs();
            if (pos < len && s.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (pos < len) {
                list.add(parseValue());
                skipWs();
                if (pos < len && s.charAt(pos) == ',') {
                    pos++;
                    continue;
                }
                if (pos < len && s.charAt(pos) == ']') {
                    pos++;
                    return list;
                }
                throw new IllegalArgumentException("Expected ',' or ']' at " + pos);
            }
            throw new IllegalArgumentException("Unterminated JSON array");
        }

        private String parseString() {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < len) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (pos >= len) throw new IllegalArgumentException("Unterminated escape");
                    char esc = s.charAt(pos++);
                    switch (esc) {
                        case '"' -> sb.append('"');
                        case '\\' -> sb.append('\\');
                        case '/' -> sb.append('/');
                        case 'b' -> sb.append('\b');
                        case 'f' -> sb.append('\f');
                        case 'n' -> sb.append('\n');
                        case 'r' -> sb.append('\r');
                        case 't' -> sb.append('\t');
                        case 'u' -> {
                            if (pos + 4 > len) throw new IllegalArgumentException("Invalid unicode escape");
                            int code = Integer.parseInt(s.substring(pos, pos + 4), 16);
                            sb.append((char) code);
                            pos += 4;
                        }
                        default -> sb.append(esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated JSON string");
        }

        private Number parseNumber() {
            int start = pos;
            if (s.charAt(pos) == '-') pos++;
            while (pos < len && Character.isDigit(s.charAt(pos))) pos++;
            boolean isFloat = false;
            if (pos < len && s.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                while (pos < len && Character.isDigit(s.charAt(pos))) pos++;
            }
            if (pos < len && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < len && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
                while (pos < len && Character.isDigit(s.charAt(pos))) pos++;
            }
            String num = s.substring(start, pos);
            if (isFloat) return Double.parseDouble(num);
            long lv = Long.parseLong(num);
            if (lv >= Integer.MIN_VALUE && lv <= Integer.MAX_VALUE) return (int) lv;
            return lv;
        }
    }
}
