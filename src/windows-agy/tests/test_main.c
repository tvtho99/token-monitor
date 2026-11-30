// test_main.c - điểm vào của bộ test + tiện ích dùng chung.
#include "test.h"

int g_checks = 0;
int g_failures = 0;

static void print_utf8(const WCHAR *s) {
    char buf[1024];
    int n = WideCharToMultiByte(CP_UTF8, 0, s, -1, buf, (int)sizeof(buf), NULL, NULL);
    printf("%s", n > 0 ? buf : "<?>");
}

void check_wstr(const WCHAR *actual, const WCHAR *expected, const char *file, int line) {
    g_checks++;
    if (lstrcmpW(actual, expected) == 0) return;
    g_failures++;
    printf("    FAIL %s:%d\n      expected: \"", file, line);
    print_utf8(expected);
    printf("\"\n      actual:   \"");
    print_utf8(actual);
    printf("\"\n");
}

void test_tmpdir(WCHAR *out, size_t cap) {
    static int counter = 0;
    WCHAR base[MAX_PATH];
    GetTempPathW(MAX_PATH, base);
    out[0] = 0;
    w_copy(out, cap, base);
    w_cat(out, cap, L"agy-test-");
    w_cat_uint(out, cap, GetCurrentProcessId(), 1);
    w_cat(out, cap, L"-");
    w_cat_uint(out, cap, (u32)++counter, 1);
    CreateDirectoryW(out, NULL);
}

void test_rmdir(const WCHAR *dir) {
    WCHAR pattern[MAX_PATH];
    w_copy(pattern, MAX_PATH, dir);
    w_cat(pattern, MAX_PATH, L"\\*");
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pattern, &fd);
    if (h != INVALID_HANDLE_VALUE) {
        do {
            if (w_eq(fd.cFileName, L".") || w_eq(fd.cFileName, L"..")) continue;
            WCHAR path[MAX_PATH];
            w_copy(path, MAX_PATH, dir);
            w_cat(path, MAX_PATH, L"\\");
            w_cat(path, MAX_PATH, fd.cFileName);
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) test_rmdir(path);
            else DeleteFileW(path);
        } while (FindNextFileW(h, &fd));
        FindClose(h);
    }
    RemoveDirectoryW(dir);
}

void test_write_file(const WCHAR *path, const char *content) {
    HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(h, content, (DWORD)strlen(content), &written, NULL);
    CloseHandle(h);
}

int test_read_file(const WCHAR *path, char *buf, int cap) {
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return -1;
    DWORD got = 0;
    BOOL ok = ReadFile(h, buf, (DWORD)(cap - 1), &got, NULL);
    CloseHandle(h);
    if (!ok) return -1;
    buf[got] = 0;
    return (int)got;
}

#if defined(_MSC_VER) && defined(_DEBUG)
#include <crtdbg.h>
// Bản debug của MSVC (/RTC1): đưa mọi báo cáo lỗi lúc chạy ra stderr thay vì hộp thoại.
static void runtime_reports_to_stderr(void) {
    int kinds[3] = {_CRT_WARN, _CRT_ERROR, _CRT_ASSERT};
    for (int i = 0; i < 3; i++) {
        _CrtSetReportMode(kinds[i], _CRTDBG_MODE_FILE);
        _CrtSetReportFile(kinds[i], _CRTDBG_FILE_STDERR);
    }
}
#else
static void runtime_reports_to_stderr(void) {}
#endif

int main(void) {
    // Test hỏng thì thoát với mã lỗi, không treo ở hộp thoại báo lỗi của Windows.
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    runtime_reports_to_stderr();

    printf("base\n");
    test_base();
    printf("json\n");
    test_json();
    printf("time\n");
    test_time();
    printf("store\n");
    test_store();
    printf("guard\n");
    test_guard();
    printf("switch\n");
    test_switch();
    printf("credential manager (disposable fixture namespaces)\n");
    test_cred();
    // Toàn bộ các test trên chạy với bộ cấp phát có vùng canh (tests/test_alloc.c).
    printf("memory\n");
    CHECK(test_alloc_corruptions() == 0);
    CHECK(test_alloc_outstanding() == 0);

    printf("\n%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
