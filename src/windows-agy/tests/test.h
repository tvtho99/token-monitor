// test.h - khung test tối thiểu: không framework, CHECK đếm lỗi, chạy hết rồi báo.
// Bản test link CRT bình thường (printf); chỉ mã trong src/ mới phải chạy được không CRT.
#ifndef AGY_TEST_H
#define AGY_TEST_H
#include <stdio.h>
#include <string.h>
#include "../base.h"

extern int g_checks;
extern int g_failures;

#define CHECK(cond) \
    do { \
        g_checks++; \
        if (!(cond)) { \
            g_failures++; \
            printf("    FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond); \
        } \
    } while (0)

#define CHECK_WSTR(actual, expected) check_wstr((actual), (expected), __FILE__, __LINE__)
void check_wstr(const WCHAR *actual, const WCHAR *expected, const char *file, int line);

#define RUN(fn) \
    do { \
        printf("  %s\n", #fn); \
        fn(); \
    } while (0)

// Thư mục tạm riêng cho một test; tự tạo. Xóa bằng test_rmdir.
void test_tmpdir(WCHAR *out, size_t cap);
void test_rmdir(const WCHAR *dir);
void test_write_file(const WCHAR *path, const char *content);
// Đọc cả file vào buf (kết thúc bằng 0). Trả số byte, -1 nếu lỗi.
int test_read_file(const WCHAR *path, char *buf, int cap);

// Bộ cấp phát của bộ test (tests/test_alloc.c): số khối chưa giải phóng, số lần phát hiện ghi tràn.
int test_alloc_outstanding(void);
int test_alloc_corruptions(void);

void test_base(void);
void test_json(void);
void test_time(void);
void test_store(void);
void test_guard(void);
void test_switch(void);
void test_cred(void);

#endif
