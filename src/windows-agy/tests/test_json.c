#include "test.h"
#include "../json.h"

static bool parses(const char *text) {
    JsonVal v;
    return json_parse(text, strlen(text), &v);
}

static void accepts_valid_documents(void) {
    CHECK(parses("{}"));
    CHECK(parses("[]"));
    CHECK(parses("  {\"a\": [1, 2.5, -3e+2, true, false, null, \"x\"], \"b\": {\"c\": {}}}\r\n"));
    CHECK(parses("\"just a string\""));
    CHECK(parses("0"));
    CHECK(parses("-0.5E-10"));
    CHECK(parses("\"esc \\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9\""));
}

static void rejects_invalid_documents(void) {
    CHECK(!parses(""));
    CHECK(!parses("   "));
    CHECK(!parses("{\"accounts\": [not-valid-json]}"));
    CHECK(!parses("{ not a valid json "));
    CHECK(!parses("{\"a\":1,}"));
    CHECK(!parses("[1,]"));
    CHECK(!parses("{\"a\" 1}"));
    CHECK(!parses("{'a':1}"));
    CHECK(!parses("{\"a\":1} x"));
    CHECK(!parses("\"unterminated"));
    CHECK(!parses("\"bad \\x escape\""));
    CHECK(!parses("\"bad \\u12G4\""));
    CHECK(!parses("\"raw \n newline\""));
    CHECK(!parses("01"));
    CHECK(!parses("1."));
    CHECK(!parses(".5"));
    CHECK(!parses("+1"));
    CHECK(!parses("1e"));
    CHECK(!parses("tru"));
    CHECK(!parses("nul"));
    CHECK(!parses("{\"token\": \"x\", unclosed"));
}

static void rejects_non_utf8(void) {
    const char bad[] = {'"', (char)0xFF, (char)0xFE, '"'};
    JsonVal v;
    CHECK(!json_parse(bad, sizeof(bad), &v));
}

static void depth_is_limited(void) {
    char deep[2 * (JSON_MAX_DEPTH + 2) + 1];
    int n = JSON_MAX_DEPTH + 1;
    for (int i = 0; i < n; i++) deep[i] = '[';
    for (int i = 0; i < n; i++) deep[n + i] = ']';
    deep[2 * n] = 0;
    CHECK(!parses(deep));

    n = JSON_MAX_DEPTH;
    for (int i = 0; i < n; i++) deep[i] = '[';
    for (int i = 0; i < n; i++) deep[n + i] = ']';
    deep[2 * n] = 0;
    CHECK(parses(deep));
}

static void finds_keys_and_types(void) {
    const char *text =
        "{\"id_token_email\": \"alice@example.com\", \"token\": {\"refresh_token\": \"rt\", \"expires_in\": 3599},"
        " \"flag\": true, \"nothing\": null, \"list\": [1, 2]}";
    JsonVal root, v, inner;
    CHECK(json_parse(text, strlen(text), &root));
    CHECK(json_type(root) == JSON_OBJECT);

    CHECK(json_get(root, "id_token_email", &v));
    CHECK(json_type(v) == JSON_STRING);
    WCHAR email[64];
    CHECK(json_string(v, email, COUNT_OF(email)) == 17);
    CHECK_WSTR(email, L"alice@example.com");

    CHECK(json_get(root, "token", &v));
    CHECK(json_type(v) == JSON_OBJECT);
    CHECK(json_get(v, "expires_in", &inner));
    CHECK(json_type(inner) == JSON_NUMBER);

    bool b = false;
    CHECK(json_get(root, "flag", &v));
    CHECK(json_bool(v, &b) && b);
    CHECK(json_get(root, "nothing", &v));
    CHECK(json_type(v) == JSON_NULL);
    CHECK(!json_bool(v, &b));
    CHECK(json_get(root, "list", &v));
    CHECK(json_type(v) == JSON_ARRAY);

    CHECK(!json_get(root, "missing", &v));
    CHECK(!json_get(root, "id_token", &v));          // tiền tố của khóa khác không được khớp
    CHECK(!json_get(root, "refresh_token", &v));     // khóa lồng trong không được tìm thấy ở ngoài
    CHECK(json_get(root, "list", &v));
    CHECK(!json_get(v, "x", &inner));                // không phải object
}

static void key_with_escape_matches(void) {
    const char *text = "{\"\\u0069d\": \"x\", \"a\\\"b\": 1}";
    JsonVal root, v;
    CHECK(json_parse(text, strlen(text), &root));
    CHECK(json_get(root, "id", &v));
    CHECK(json_get(root, "a\"b", &v));
}

static void iterates_arrays(void) {
    const char *text = "{\"empty\": [], \"items\": [ {\"s\": \"a,]}\"} , [1,[2]], \"x\" ]}";
    JsonVal root, arr, cur = {0}, item;
    CHECK(json_parse(text, strlen(text), &root));

    CHECK(json_get(root, "empty", &arr));
    CHECK(!json_next(arr, &cur, &item));

    CHECK(json_get(root, "items", &arr));
    cur = (JsonVal){0};
    CHECK(json_next(arr, &cur, &item) && json_type(item) == JSON_OBJECT);
    JsonVal s;
    WCHAR buf[8];
    CHECK(json_get(item, "s", &s) && json_string(s, buf, COUNT_OF(buf)) == 4);
    CHECK_WSTR(buf, L"a,]}");
    CHECK(json_next(arr, &cur, &item) && json_type(item) == JSON_ARRAY);
    CHECK(json_next(arr, &cur, &item) && json_type(item) == JSON_STRING);
    CHECK(!json_next(arr, &cur, &item));

    cur = (JsonVal){0};
    CHECK(!json_next(root, &cur, &item));            // không phải mảng
}

static void decodes_strings(void) {
    JsonVal v;
    WCHAR buf[32];

    const char *esc = "\"a\\\"b\\\\c\\/d\\n\\t\\u00e9\\u1EDD\"";
    CHECK(json_parse(esc, strlen(esc), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == 11);
    CHECK_WSTR(buf, L"a\"b\\c/d\n\t\u00E9\u1EDD");

    const char *raw = "\"Gi\xE1\xBB\x9D reset\"";             // UTF-8 thô
    CHECK(json_parse(raw, strlen(raw), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == 9);
    CHECK_WSTR(buf, L"Gi\u1EDD reset");

    const char *pair = "\"\\ud83d\\ude00\"";                  // cặp surrogate qua escape
    CHECK(json_parse(pair, strlen(pair), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == 2);
    CHECK(buf[0] == 0xD83D && buf[1] == 0xDE00 && buf[2] == 0);

    const char *astral = "\"\xF0\x9F\x98\x80\"";              // U+1F600 dạng UTF-8 thô
    CHECK(json_parse(astral, strlen(astral), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == 2);
    CHECK(buf[0] == 0xD83D && buf[1] == 0xDE00);

    const char *lone = "\"\\ud83d x\"";
    CHECK(json_parse(lone, strlen(lone), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == -1);

    const char *empty = "\"\"";
    CHECK(json_parse(empty, strlen(empty), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == 0);
    CHECK_WSTR(buf, L"");

    // NUL nhúng trong chuỗi sẽ cắt cụt giá trị ở mọi nơi dùng chuỗi kết thúc bằng 0 ("ab\0cd" thành "ab"),
    // nên một id hay email như vậy bị coi là không hợp lệ thay vì bị đọc sai.
    const char *nul = "\"ab\\u0000cd\"";
    CHECK(json_parse(nul, strlen(nul), &v));
    CHECK(json_string(v, buf, COUNT_OF(buf)) == -1);
}

static void string_respects_capacity(void) {
    const char *text = "\"abcdef\"";
    JsonVal v;
    WCHAR small[4];
    CHECK(json_parse(text, strlen(text), &v));
    CHECK(json_string(v, small, COUNT_OF(small)) == -1);
    WCHAR exact[7];
    CHECK(json_string(v, exact, COUNT_OF(exact)) == 6);

    const char *num = "123";
    CHECK(json_parse(num, strlen(num), &v));
    CHECK(json_string(v, exact, COUNT_OF(exact)) == -1);     // không phải chuỗi
}

void test_json(void) {
    RUN(accepts_valid_documents);
    RUN(rejects_invalid_documents);
    RUN(rejects_non_utf8);
    RUN(depth_is_limited);
    RUN(finds_keys_and_types);
    RUN(key_with_escape_matches);
    RUN(iterates_arrays);
    RUN(decodes_strings);
    RUN(string_respects_capacity);
}
