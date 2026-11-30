#include "json.h"
#include <string.h>

static bool is_ws(char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static bool is_digit(char c) {
    return c >= '0' && c <= '9';
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static const char *skip_ws(const char *p, const char *end) {
    while (p < end && is_ws(*p)) p++;
    return p;
}

// p trỏ vào dấu " mở. Trả vị trí ngay sau dấu " đóng, NULL nếu sai cú pháp.
static const char *skip_string(const char *p, const char *end) {
    for (p++; p < end; p++) {
        unsigned char c = (unsigned char)*p;
        if (c == '"') return p + 1;
        if (c < 0x20) return NULL;
        if (c != '\\') continue;
        if (++p >= end) return NULL;
        if (*p == 'u') {
            if (end - p < 5) return NULL;
            for (int i = 1; i <= 4; i++) {
                if (hex_val(p[i]) < 0) return NULL;
            }
            p += 4;
        } else if (!(*p == '"' || *p == '\\' || *p == '/' || *p == 'b' || *p == 'f' || *p == 'n' || *p == 'r' ||
                     *p == 't')) {
            return NULL;
        }
    }
    return NULL;
}

static const char *skip_number(const char *p, const char *end) {
    if (p < end && *p == '-') p++;
    if (p >= end) return NULL;
    if (*p == '0') {
        p++;
    } else if (*p >= '1' && *p <= '9') {
        while (p < end && is_digit(*p)) p++;
    } else {
        return NULL;
    }
    if (p < end && *p == '.') {
        p++;
        if (p >= end || !is_digit(*p)) return NULL;
        while (p < end && is_digit(*p)) p++;
    }
    if (p < end && (*p == 'e' || *p == 'E')) {
        p++;
        if (p < end && (*p == '+' || *p == '-')) p++;
        if (p >= end || !is_digit(*p)) return NULL;
        while (p < end && is_digit(*p)) p++;
    }
    return p;
}

static const char *skip_literal(const char *p, const char *end, const char *literal, size_t n) {
    if ((size_t)(end - p) < n || memcmp(p, literal, n) != 0) return NULL;
    return p + n;
}

// Trả vị trí ngay sau giá trị bắt đầu tại p, NULL nếu sai cú pháp hoặc lồng quá sâu.
static const char *skip_value(const char *p, const char *end, int depth) {
    if (p >= end) return NULL;
    switch (*p) {
    case '{':
    case '[': {
        if (depth >= JSON_MAX_DEPTH) return NULL;
        bool is_object = *p == '{';
        char close = is_object ? '}' : ']';
        p = skip_ws(p + 1, end);
        if (p < end && *p == close) return p + 1;
        for (;;) {
            if (is_object) {
                if (p >= end || *p != '"') return NULL;
                p = skip_string(p, end);
                if (!p) return NULL;
                p = skip_ws(p, end);
                if (p >= end || *p != ':') return NULL;
                p = skip_ws(p + 1, end);
            }
            p = skip_value(p, end, depth + 1);
            if (!p) return NULL;
            p = skip_ws(p, end);
            if (p >= end) return NULL;
            if (*p == close) return p + 1;
            if (*p != ',') return NULL;
            p = skip_ws(p + 1, end);
        }
    }
    case '"':
        return skip_string(p, end);
    case 't':
        return skip_literal(p, end, "true", 4);
    case 'f':
        return skip_literal(p, end, "false", 5);
    case 'n':
        return skip_literal(p, end, "null", 4);
    default:
        return skip_number(p, end);
    }
}

bool json_parse(const char *text, size_t len, JsonVal *root) {
    root->p = NULL;
    root->end = NULL;
    if (len == 0 || !utf8_valid(text, len)) return false;
    const char *end = text + len;
    const char *start = skip_ws(text, end);
    const char *after = skip_value(start, end, 0);
    if (!after || skip_ws(after, end) != end) return false;
    root->p = start;
    root->end = after;
    return true;
}

JsonType json_type(JsonVal v) {
    if (!v.p || v.p >= v.end) return JSON_INVALID;
    switch (*v.p) {
    case '{':
        return JSON_OBJECT;
    case '[':
        return JSON_ARRAY;
    case '"':
        return JSON_STRING;
    case 't':
    case 'f':
        return JSON_BOOL;
    case 'n':
        return JSON_NULL;
    default:
        return JSON_NUMBER;
    }
}

static bool read_hex4(const char **cursor, const char *end, u32 *out) {
    const char *p = *cursor;
    if (end - p < 4) return false;
    u32 value = 0;
    for (int i = 0; i < 4; i++) {
        int h = hex_val(p[i]);
        if (h < 0) return false;
        value = (value << 4) | (u32)h;
    }
    *out = value;
    *cursor = p + 4;
    return true;
}

// Giải mã chuỗi JSON [p, end): p tại dấu " mở, end ngay sau dấu " đóng. -1 nếu lỗi hoặc không đủ chỗ.
static int decode_string(const char *p, const char *end, WCHAR *dst, int cap) {
    int n = 0;
    if (cap <= 0) return -1;
    p++;
    end--;
    while (p < end) {
        u32 cp;
        unsigned char c = (unsigned char)*p;
        if (c == '\\') {
            if (end - p < 2) return -1;
            char escape = p[1];
            p += 2;
            switch (escape) {
            case '"':
                cp = '"';
                break;
            case '\\':
                cp = '\\';
                break;
            case '/':
                cp = '/';
                break;
            case 'b':
                cp = 8;
                break;
            case 'f':
                cp = 12;
                break;
            case 'n':
                cp = 10;
                break;
            case 'r':
                cp = 13;
                break;
            case 't':
                cp = 9;
                break;
            case 'u':
                if (!read_hex4(&p, end, &cp)) return -1;
                if (cp >= 0xDC00 && cp <= 0xDFFF) return -1; // nửa sau của cặp surrogate đứng lẻ
                if (cp >= 0xD800 && cp <= 0xDBFF) {
                    u32 low;
                    if (end - p < 2 || p[0] != '\\' || p[1] != 'u') return -1;
                    p += 2;
                    if (!read_hex4(&p, end, &low) || low < 0xDC00 || low > 0xDFFF) return -1;
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
                }
                break;
            default:
                return -1;
            }
        } else if (c < 0x80) {
            cp = c;
            p++;
        } else {
            // Văn bản đã qua utf8_valid; vẫn kiểm độ dài để không bao giờ đọc quá vùng.
            int extra = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : 1;
            if (end - p <= extra) return -1;
            cp = c & (0x3Fu >> extra);
            for (int i = 1; i <= extra; i++) cp = (cp << 6) | ((unsigned char)p[i] & 0x3Fu);
            p += extra + 1;
        }

        // NUL nhúng sẽ cắt cụt giá trị ở mọi nơi dùng chuỗi kết thúc bằng 0: coi là không hợp lệ.
        if (cp == 0) return -1;
        if (cp >= 0x10000) {
            if (n + 2 >= cap) return -1;
            cp -= 0x10000;
            dst[n++] = (WCHAR)(0xD800 + (cp >> 10));
            dst[n++] = (WCHAR)(0xDC00 + (cp & 0x3FF));
        } else {
            if (n + 1 >= cap) return -1;
            dst[n++] = (WCHAR)cp;
        }
    }
    dst[n] = 0;
    return n;
}

int json_string(JsonVal v, WCHAR *dst, int cap) {
    if (cap > 0) dst[0] = 0;
    if (json_type(v) != JSON_STRING) return -1;
    int n = decode_string(v.p, v.end, dst, cap);
    if (n < 0 && cap > 0) dst[0] = 0;
    return n;
}

static bool key_equals(const char *p, const char *key_end, const char *key) {
    WCHAR decoded[64];
    int n = decode_string(p, key_end, decoded, (int)COUNT_OF(decoded));
    if (n < 0) return false;
    int i = 0;
    for (; i < n && key[i]; i++) {
        if (decoded[i] != (WCHAR)(unsigned char)key[i]) return false;
    }
    return i == n && key[i] == 0;
}

bool json_get(JsonVal obj, const char *key, JsonVal *out) {
    if (json_type(obj) != JSON_OBJECT) return false;
    const char *end = obj.end;
    const char *p = skip_ws(obj.p + 1, end);
    while (p < end && *p == '"') {
        const char *key_end = skip_string(p, end);
        if (!key_end) return false;
        bool match = key_equals(p, key_end, key);
        p = skip_ws(key_end, end);
        if (p >= end || *p != ':') return false;
        const char *value = skip_ws(p + 1, end);
        const char *value_end = skip_value(value, end, 0);
        if (!value_end) return false;
        if (match) {
            out->p = value;
            out->end = value_end;
            return true;
        }
        p = skip_ws(value_end, end);
        if (p < end && *p == ',') p = skip_ws(p + 1, end);
    }
    return false;
}

bool json_next(JsonVal arr, JsonVal *cursor, JsonVal *item) {
    if (json_type(arr) != JSON_ARRAY) return false;
    const char *end = arr.end;
    const char *p;
    if (!cursor->p) {
        p = skip_ws(arr.p + 1, end);
    } else {
        p = skip_ws(cursor->end, end);
        if (p >= end || *p != ',') return false;
        p = skip_ws(p + 1, end);
    }
    if (p >= end || *p == ']') return false;
    const char *value_end = skip_value(p, end, 0);
    if (!value_end) return false;
    item->p = p;
    item->end = value_end;
    *cursor = *item;
    return true;
}

bool json_bool(JsonVal v, bool *out) {
    if (json_type(v) != JSON_BOOL) return false;
    *out = *v.p == 't';
    return true;
}

void out_bytes(Out *o, const char *bytes, size_t n) {
    if (o->overflow || n > o->cap - o->len) {
        o->overflow = true;
        return;
    }
    memcpy(o->buf + o->len, bytes, n);
    o->len += n;
}

// Chuỗi JSON từ UTF-16, escape giống serde_json: \" \\ \b \f \n \r \t, ký tự điều khiển khác
// thành \u00XX, phần còn lại ghi thẳng UTF-8.
void out_json_string(Out *o, const WCHAR *s) {
    static const char HEX[] = "0123456789abcdef";
    OUT_LIT(o, "\"");
    for (; *s; s++) {
        u32 c = *s;
        if (c >= 0xD800 && c <= 0xDBFF && s[1] >= 0xDC00 && s[1] <= 0xDFFF) {
            c = 0x10000 + ((c - 0xD800) << 10) + ((u32)s[1] - 0xDC00);
            s++;
        } else if (c >= 0xD800 && c <= 0xDFFF) {
            c = 0xFFFD; // nửa cặp surrogate đứng lẻ
        }
        char b[6];
        if (c == '"') {
            OUT_LIT(o, "\\\"");
        } else if (c == '\\') {
            OUT_LIT(o, "\\\\");
        } else if (c == '\b') {
            OUT_LIT(o, "\\b");
        } else if (c == '\f') {
            OUT_LIT(o, "\\f");
        } else if (c == '\n') {
            OUT_LIT(o, "\\n");
        } else if (c == '\r') {
            OUT_LIT(o, "\\r");
        } else if (c == '\t') {
            OUT_LIT(o, "\\t");
        } else if (c < 0x20) {
            b[0] = '\\';
            b[1] = 'u';
            b[2] = '0';
            b[3] = '0';
            b[4] = HEX[c >> 4];
            b[5] = HEX[c & 15];
            out_bytes(o, b, 6);
        } else if (c < 0x80) {
            b[0] = (char)c;
            out_bytes(o, b, 1);
        } else if (c < 0x800) {
            b[0] = (char)(0xC0 | (c >> 6));
            b[1] = (char)(0x80 | (c & 0x3F));
            out_bytes(o, b, 2);
        } else if (c < 0x10000) {
            b[0] = (char)(0xE0 | (c >> 12));
            b[1] = (char)(0x80 | ((c >> 6) & 0x3F));
            b[2] = (char)(0x80 | (c & 0x3F));
            out_bytes(o, b, 3);
        } else {
            b[0] = (char)(0xF0 | (c >> 18));
            b[1] = (char)(0x80 | ((c >> 12) & 0x3F));
            b[2] = (char)(0x80 | ((c >> 6) & 0x3F));
            b[3] = (char)(0x80 | (c & 0x3F));
            out_bytes(o, b, 4);
        }
    }
    OUT_LIT(o, "\"");
}
