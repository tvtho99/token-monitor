// json.h - bộ đọc JSON tối thiểu trên văn bản UTF-8, không cấp phát.
// json_parse kiểm tra cú pháp TOÀN BỘ văn bản một lần; các hàm còn lại chỉ đi lại trên
// vùng đã kiểm tra. Đủ cho accounts.json và blob credential (chỉ cần lấy vài field).
#ifndef AGY_JSON_H
#define AGY_JSON_H
#include "base.h"

// Cùng giới hạn lồng nhau với serde_json của bản Tauri.
#define JSON_MAX_DEPTH 128

// [p, end) là đúng một giá trị JSON đã hợp lệ.
typedef struct JsonVal {
    const char *p;
    const char *end;
} JsonVal;

typedef enum JsonType {
    JSON_INVALID,
    JSON_NULL,
    JSON_BOOL,
    JSON_NUMBER,
    JSON_STRING,
    JSON_ARRAY,
    JSON_OBJECT
} JsonType;

// false nếu không phải UTF-8 hợp lệ, sai cú pháp, lồng quá JSON_MAX_DEPTH, hoặc còn rác phía sau.
bool json_parse(const char *text, size_t len, JsonVal *root);
JsonType json_type(JsonVal v);
// Tìm khóa (ASCII) trong object. false nếu v không phải object hoặc không có khóa.
bool json_get(JsonVal obj, const char *key, JsonVal *out);
// Duyệt mảng: khởi tạo *cursor = (JsonVal){0}, gọi tới khi trả false.
bool json_next(JsonVal arr, JsonVal *cursor, JsonVal *item);
bool json_bool(JsonVal v, bool *out);
// Giải mã chuỗi (kể cả \uXXXX và cặp surrogate) sang UTF-16.
// Trả số WCHAR đã ghi (không tính 0 cuối); -1 nếu không phải chuỗi, escape lỗi, hoặc không đủ chỗ.
int json_string(JsonVal v, WCHAR *dst, int cap);

typedef struct Out {
    char *buf;
    size_t len;
    size_t cap;
    bool overflow; // đã thiếu chỗ: không bao giờ được ghi kết quả ra đĩa
} Out;

#define OUT_LIT(o, literal) out_bytes((o), (literal), sizeof(literal) - 1)
void out_bytes(Out *out, const char *bytes, size_t n);
void out_json_string(Out *out, const WCHAR *s);

#endif
