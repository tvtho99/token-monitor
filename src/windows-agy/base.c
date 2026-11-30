#include "base.h"

size_t w_len(const WCHAR *s) {
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

bool w_copy(WCHAR *dst, size_t cap, const WCHAR *src) {
    if (cap == 0) return false;
    size_t i = 0;
    for (; src[i] && i + 1 < cap; i++) dst[i] = src[i];
    dst[i] = 0;
    return src[i] == 0;
}

bool w_cat(WCHAR *dst, size_t cap, const WCHAR *src) {
    size_t n = 0;
    while (n < cap && dst[n]) n++;
    if (n >= cap) return false;
    return w_copy(dst + n, cap - n, src);
}

bool w_cat_uint(WCHAR *dst, size_t cap, u32 value, int min_digits) {
    WCHAR reversed[16];
    int n = 0;
    do {
        reversed[n++] = (WCHAR)(L'0' + value % 10);
        value /= 10;
    } while (value && n < 15);
    while (n < min_digits && n < 15) reversed[n++] = L'0';
    WCHAR text[16];
    for (int i = 0; i < n; i++) text[i] = reversed[n - 1 - i];
    text[n] = 0;
    return w_cat(dst, cap, text);
}

bool w_eq(const WCHAR *a, const WCHAR *b) {
    for (; *a && *a == *b; a++, b++) {}
    return *a == *b;
}

WCHAR w_lower_ascii(WCHAR c) {
    return (c >= L'A' && c <= L'Z') ? (WCHAR)(c + (L'a' - L'A')) : c;
}

bool w_ieq_ascii(const WCHAR *a, const WCHAR *b) {
    for (; *a && w_lower_ascii(*a) == w_lower_ascii(*b); a++, b++) {}
    return w_lower_ascii(*a) == w_lower_ascii(*b);
}

bool w_is_space(WCHAR c) {
    return c == L' ' || (c >= 0x09 && c <= 0x0D) || c == 0x85 || c == 0xA0 || c == 0x1680 ||
           (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029 || c == 0x202F || c == 0x205F ||
           c == 0x3000 || c == 0xFEFF;
}

void w_trim(WCHAR *s) {
    size_t start = 0;
    size_t end = w_len(s);
    while (start < end && w_is_space(s[start])) start++;
    while (end > start && w_is_space(s[end - 1])) end--;
    size_t n = end - start;
    for (size_t i = 0; i < n; i++) s[i] = s[start + i];
    s[n] = 0;
}

// Bộ test thay hai hàm này bằng bản có vùng canh hai đầu và đếm rò rỉ (tests/test_alloc.c).
#ifndef AGY_TEST_ALLOC
void *mem_alloc(size_t size) {
    return HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, size ? size : 1);
}

void mem_free(void *p) {
    if (p) HeapFree(GetProcessHeap(), 0, p);
}
#endif

void mem_wipe(void *p, size_t size) {
    SecureZeroMemory(p, size);
}

bool utf8_valid(const char *s, size_t len) {
    if (len == 0) return true;
    if (len > 0x7FFFFFFF) return false;
    return MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, (int)len, NULL, 0) > 0;
}

#ifdef AGY_NOCRT
// Bản phát hành không có CRT. GCC vẫn có thể sinh lời gọi tới bốn hàm này (chép/xóa struct),
// nên tự cấp bản tối thiểu. build.bat tắt việc tự nhận dạng vòng lặp thành memset/memcpy
// (-fno-tree-loop-distribute-patterns), nếu không các hàm dưới sẽ tự gọi chính nó.
void *memset(void *dst, int c, size_t n) {
    u8 *d = dst;
    while (n--) *d++ = (u8)c;
    return dst;
}

void *memcpy(void *dst, const void *src, size_t n) {
    u8 *d = dst;
    const u8 *s = src;
    while (n--) *d++ = *s++;
    return dst;
}

void *memmove(void *dst, const void *src, size_t n) {
    u8 *d = dst;
    const u8 *s = src;
    if (d < s) {
        while (n--) *d++ = *s++;
    } else {
        d += n;
        s += n;
        while (n--) *--d = *--s;
    }
    return dst;
}

int memcmp(const void *a, const void *b, size_t n) {
    const u8 *x = a;
    const u8 *y = b;
    for (; n--; x++, y++) {
        if (*x != *y) return *x < *y ? -1 : 1;
    }
    return 0;
}

// Canary của -fstack-protector-strong. main.c nạp giá trị ngẫu nhiên trước khi chạy mã nào khác.
uintptr_t __stack_chk_guard = 0x2B992DDFA23249D6ull;

void __stack_chk_fail(void) {
    ExitProcess(0xC0000409u); // STATUS_STACK_BUFFER_OVERRUN
    for (;;) {}
}
#endif
