#include "test.h"

static void copy_and_cat_are_bounded(void) {
    WCHAR buf[6];
    CHECK(w_copy(buf, COUNT_OF(buf), L"abc"));
    CHECK_WSTR(buf, L"abc");
    CHECK(w_cat(buf, COUNT_OF(buf), L"de"));
    CHECK_WSTR(buf, L"abcde");
    // đầy: nối thêm phải báo bị cắt và vẫn kết thúc bằng 0
    CHECK(!w_cat(buf, COUNT_OF(buf), L"f"));
    CHECK_WSTR(buf, L"abcde");
    CHECK(!w_copy(buf, COUNT_OF(buf), L"123456789"));
    CHECK_WSTR(buf, L"12345");
    CHECK(w_len(buf) == 5);
    CHECK(w_len(L"") == 0);
}

static void cat_uint_pads(void) {
    WCHAR buf[20] = L"";
    CHECK(w_cat_uint(buf, COUNT_OF(buf), 7, 2));
    CHECK(w_cat(buf, COUNT_OF(buf), L":"));
    CHECK(w_cat_uint(buf, COUNT_OF(buf), 0, 2));
    CHECK(w_cat(buf, COUNT_OF(buf), L" "));
    CHECK(w_cat_uint(buf, COUNT_OF(buf), 4294967295u, 1));
    CHECK_WSTR(buf, L"07:00 4294967295");
    WCHAR tiny[3] = L"";
    CHECK(!w_cat_uint(tiny, COUNT_OF(tiny), 12345, 1));
}

static void compare_ascii_case_only(void) {
    CHECK(w_eq(L"abc", L"abc"));
    CHECK(!w_eq(L"abc", L"abd"));
    CHECK(!w_eq(L"abc", L"ab"));
    CHECK(w_ieq_ascii(L"Alice@Example.COM", L"alice@example.com"));
    CHECK(!w_ieq_ascii(L"alice", L"alicex"));
    // chữ ngoài ASCII không được gộp hoa thường
    CHECK(!w_ieq_ascii(L"É", L"é"));
    CHECK(w_lower_ascii(L'Z') == L'z');
    CHECK(w_lower_ascii(L'5') == L'5');
}

static void trim_in_place(void) {
    WCHAR a[] = L"  \t Pro #3 \r\n";
    w_trim(a);
    CHECK_WSTR(a, L"Pro #3");
    WCHAR b[] = L"   ";
    w_trim(b);
    CHECK_WSTR(b, L"");
    WCHAR c[] = L"x";
    w_trim(c);
    CHECK_WSTR(c, L"x");
    CHECK(w_is_space(L' ') && w_is_space(L'\n') && w_is_space(0x3000));
    CHECK(!w_is_space(L'a') && !w_is_space(0));
}

static void alloc_is_zeroed_and_wipe_clears(void) {
    u8 *p = mem_alloc(64);
    CHECK(p != NULL);
    if (!p) return;
    int nonzero = 0;
    for (int i = 0; i < 64; i++) nonzero += p[i] != 0;
    CHECK(nonzero == 0);
    memset(p, 0xAB, 64);
    mem_wipe(p, 64);
    nonzero = 0;
    for (int i = 0; i < 64; i++) nonzero += p[i] != 0;
    CHECK(nonzero == 0);
    mem_free(p);
    mem_free(NULL);
}

static void utf8_validation(void) {
    CHECK(utf8_valid("abc", 3));
    CHECK(utf8_valid("gi\xE1\xBB\x9D", 5));   // "giờ"
    CHECK(!utf8_valid("\xFF\xFE\xFD", 3));
    CHECK(!utf8_valid("\xC0\x80", 2));         // overlong
    CHECK(!utf8_valid("\xE1\xBB", 2));         // thiếu byte
    CHECK(utf8_valid("", 0));
}

void test_base(void) {
    RUN(copy_and_cat_are_bounded);
    RUN(cat_uint_pads);
    RUN(compare_ascii_case_only);
    RUN(trim_in_place);
    RUN(alloc_is_zeroed_and_wipe_clears);
    RUN(utf8_validation);
}
