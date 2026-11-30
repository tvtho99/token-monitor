#include "test.h"
#include "../procguard.h"

static GuardRoots roots_with(const WCHAR *agy, const WCHAR *antigravity) {
    GuardRoots r;
    memset(&r, 0, sizeof(r));
    w_copy(r.agy_dir, MAX_PATH, agy);
    w_copy(r.antigravity_dir, MAX_PATH, antigravity);
    return r;
}

static GuardRoots test_roots(void) {
    return roots_with(L"C:\\Users\\test\\AppData\\Local\\agy\\bin",
                      L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity");
}

static void path_prefix_by_component(void) {
    CHECK(path_starts_with(L"C:\\a\\b\\c.exe", L"C:\\a\\b"));
    CHECK(path_starts_with(L"C:\\a\\b", L"C:\\a\\b"));
    CHECK(path_starts_with(L"c:/A/B/c.exe", L"C:\\a\\b\\"));
    CHECK(path_starts_with(L"C:\\a\\.\\b\\c.exe", L"C:\\a\\b"));
    CHECK(path_starts_with(L"\\\\?\\C:\\a\\b\\c.exe", L"C:\\a\\b"));
    CHECK(!path_starts_with(L"C:\\a\\bc\\d.exe", L"C:\\a\\b"));   // "bc" không phải "b"
    CHECK(!path_starts_with(L"C:\\a", L"C:\\a\\b"));
    CHECK(!path_starts_with(L"C:\\a\\b", L""));
    CHECK(!path_starts_with(L"D:\\a\\b\\c.exe", L"C:\\a\\b"));
}

static void matches_known_processes(void) {
    GuardRoots roots = test_roots();
    ProcSample samples[] = {
        {101, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe"},
        {102, L"Antigravity.exe", L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"},
        {103, L"language_server.exe",
         L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server.exe"},
    };
    ProcList out;
    find_blockers(samples, 3, &roots, 999, &out);
    CHECK(out.total == 3 && out.count == 3);
    CHECK(out.items[0].pid == 101);
    CHECK_WSTR(out.items[0].name, L"agy.exe");
    CHECK(out.items[1].pid == 102);
    CHECK_WSTR(out.items[1].name, L"Antigravity.exe");
    CHECK(out.items[2].pid == 103);
    CHECK_WSTR(out.items[2].name, L"language_server.exe");
}

static void wrong_directory_is_not_a_blocker(void) {
    GuardRoots roots = test_roots();
    ProcSample samples[] = {
        {201, L"agy.exe", L"C:\\other\\bin\\agy.exe"},
        {202, L"Antigravity.exe", L"C:\\other\\Antigravity.exe"},
        {203, L"language_server.exe", L"C:\\Program Files\\SomeApp\\language_server.exe"},
        {204, L"language_server.exe",
         L"C:\\Users\\test\\AppData\\Local\\Programs\\AntigravityExtra\\language_server.exe"},
        // tên đúng nhưng nằm trong thư mục của công cụ kia
        {205, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity\\agy.exe"},
    };
    ProcList out;
    find_blockers(samples, 5, &roots, 999, &out);
    CHECK(out.total == 0 && out.count == 0);
}

static void unknown_exe_path_is_skipped(void) {
    GuardRoots roots = test_roots();
    ProcSample samples[] = {
        {301, L"agy.exe", NULL}, {302, L"Antigravity.exe", NULL}, {303, L"language_server.exe", NULL}};
    ProcList out;
    find_blockers(samples, 3, &roots, 999, &out);
    CHECK(out.total == 0);
}

static void names_and_paths_ignore_case(void) {
    GuardRoots roots = roots_with(L"c:\\users\\test\\appdata\\local\\agy\\bin",
                                  L"c:\\users\\test\\appdata\\local\\programs\\antigravity");
    ProcSample samples[] = {
        {401, L"AGY.EXE", L"C:\\USERS\\TEST\\APPDATA\\LOCAL\\AGY\\BIN\\AGY.EXE"},
        {402, L"antigravity.exe", L"C:\\Users\\Test\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"},
        {403, L"LANGUAGE_SERVER.EXE",
         L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server.exe"},
    };
    ProcList out;
    find_blockers(samples, 3, &roots, 999, &out);
    CHECK(out.total == 3);
    CHECK(out.items[0].pid == 401 && out.items[1].pid == 402 && out.items[2].pid == 403);
}

static void slash_style_does_not_matter(void) {
    GuardRoots roots = roots_with(L"C:/Users/test/AppData/Local/agy/bin/",
                                  L"C:/Users/test/AppData/Local/Programs/Antigravity/");
    ProcSample samples[] = {
        {501, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe"},
        {502, L"Antigravity.exe", L"C:/Users/test/AppData/Local/Programs/Antigravity/Antigravity.exe"},
        {503, L"language_server.exe",
         L"C:\\Users\\test/AppData\\Local/Programs\\Antigravity/resources\\bin/language_server.exe"},
    };
    ProcList out;
    find_blockers(samples, 3, &roots, 999, &out);
    CHECK(out.total == 3);
    CHECK(out.items[0].pid == 501 && out.items[1].pid == 502 && out.items[2].pid == 503);
}

static void self_pid_is_excluded(void) {
    GuardRoots roots = test_roots();
    ProcSample samples[] = {{601, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe"}};
    ProcList out;
    find_blockers(samples, 1, &roots, 601, &out);
    CHECK(out.total == 0);
}

static void sorted_by_pid_and_unrelated_skipped(void) {
    GuardRoots roots = test_roots();
    ProcSample samples[] = {
        {703, L"language_server.exe",
         L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server.exe"},
        {701, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe"},
        {702, L"notepad.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\notepad.exe"},
        // tên tiến trình và tên file exe phải cùng khớp
        {704, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\helper.exe"},
    };
    ProcList out;
    find_blockers(samples, 4, &roots, 999, &out);
    CHECK(out.total == 2 && out.count == 2);
    CHECK(out.items[0].pid == 701 && out.items[1].pid == 703);
}

static void list_keeps_lowest_pids_but_counts_all(void) {
    GuardRoots roots = test_roots();
    ProcSample samples[PROC_LIST_CAP + 5];
    int n = (int)COUNT_OF(samples);
    for (int i = 0; i < n; i++) {
        samples[i].pid = (u32)(1000 - i); // thứ tự giảm dần để buộc phải chèn có sắp xếp
        samples[i].name = L"agy.exe";
        samples[i].exe = L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe";
    }
    ProcList out;
    find_blockers(samples, n, &roots, 1, &out);
    CHECK(out.total == n);
    CHECK(out.count == PROC_LIST_CAP);
    CHECK(out.items[0].pid == (u32)(1000 - n + 1));
    for (int i = 1; i < out.count; i++) CHECK(out.items[i].pid == out.items[i - 1].pid + 1);
}

// %LOCALAPPDATA% có thể đi qua junction hoặc tên 8.3, còn Windows báo đường dẫn exe ở dạng đã giải.
// Guard phải khớp cả với đường dẫn thật của thư mục cài đặt, nếu không sẽ bỏ sót mọi blocker.
static void matches_resolved_install_dirs(void) {
    GuardRoots roots = roots_with(L"C:\\Users\\test\\AppData\\Local\\agy\\bin",
                                  L"C:\\Users\\test\\AppData\\Local\\Programs\\Antigravity");
    w_copy(roots.agy_real, MAX_PATH, L"\\\\?\\D:\\Profiles\\test\\AppData\\Local\\agy\\bin");
    w_copy(roots.antigravity_real, MAX_PATH, L"\\\\?\\D:\\Profiles\\test\\AppData\\Local\\Programs\\Antigravity");
    ProcSample samples[] = {
        {801, L"agy.exe", L"D:\\Profiles\\test\\AppData\\Local\\agy\\bin\\agy.exe"},
        {802, L"Antigravity.exe", L"D:\\Profiles\\test\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"},
        {803, L"agy.exe", L"C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe"}, // cách viết gốc vẫn khớp
        {804, L"agy.exe", L"E:\\elsewhere\\agy\\bin\\agy.exe"},
    };
    ProcList out;
    find_blockers(samples, 4, &roots, 999, &out);
    CHECK(out.total == 3);
    CHECK(out.items[0].pid == 801 && out.items[1].pid == 802 && out.items[2].pid == 803);
}

// Giải đường dẫn thật trên một thư mục có thật: thư mục con của nó phải nằm dưới gốc đã giải.
static void resolves_real_directories(void) {
    WCHAR dir[MAX_PATH], real[MAX_PATH], child[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    CHECK(guard_resolve_path(dir, real, MAX_PATH));
    CHECK(real[0] != 0);
    w_copy(child, MAX_PATH, real);
    w_cat(child, MAX_PATH, L"\\agy.exe");
    CHECK(path_starts_with(child, real));
    test_rmdir(dir);
    CHECK(!guard_resolve_path(L"C:\\definitely\\not\\here", real, MAX_PATH));
    CHECK(real[0] == 0);
}

static void roots_come_from_localappdata(void) {
    GuardRoots roots;
    CHECK(guard_roots_from_env(&roots));
    WCHAR local[MAX_PATH];
    CHECK(GetEnvironmentVariableW(L"LOCALAPPDATA", local, MAX_PATH) > 0);
    CHECK(path_starts_with(roots.agy_dir, local));
    CHECK(path_starts_with(roots.antigravity_dir, local));
    size_t n = w_len(roots.agy_dir);
    CHECK(n > 8 && w_eq(roots.agy_dir + n - 8, L"\\agy\\bin"));
    n = w_len(roots.antigravity_dir);
    CHECK(n > 21 && w_eq(roots.antigravity_dir + n - 21, L"\\Programs\\Antigravity"));
}

// Quét thật không được coi chính tiến trình test (không phải agy) là blocker và không được treo.
static void real_scan_runs(void) {
    GuardRoots roots = roots_with(L"C:\\definitely\\not\\here\\agy\\bin", L"C:\\definitely\\not\\here\\Antigravity");
    ProcList out;
    running_blockers(&roots, &out);
    CHECK(out.total == 0 && out.count == 0);
}


static void rejects_reused_pid_and_partial_snapshot(void) {
    ProcList approved = {0};
    approved.count = 1;
    approved.total = 1;
    approved.items[0].pid = 123;
    approved.items[0].started_at = 456;
    w_copy(approved.items[0].name, PROC_NAME_CAP, L"agy.exe");
    ProcList current = approved;
    CHECK(process_lists_match(&approved, &current));
    current.items[0].started_at++;
    CHECK(!process_lists_match(&approved, &current));
    current = approved;
    current.total++;
    CHECK(!process_lists_match(&approved, &current));
    current = approved;
    current.scan_failed = true;
    CHECK(!process_lists_match(&approved, &current));
}

void test_guard(void) {
    RUN(rejects_reused_pid_and_partial_snapshot);
    RUN(path_prefix_by_component);
    RUN(matches_known_processes);
    RUN(wrong_directory_is_not_a_blocker);
    RUN(unknown_exe_path_is_skipped);
    RUN(names_and_paths_ignore_case);
    RUN(slash_style_does_not_matter);
    RUN(self_pid_is_excluded);
    RUN(sorted_by_pid_and_unrelated_skipped);
    RUN(list_keeps_lowest_pids_but_counts_all);
    RUN(matches_resolved_install_dirs);
    RUN(resolves_real_directories);
    RUN(roots_come_from_localappdata);
    RUN(real_scan_runs);
}
