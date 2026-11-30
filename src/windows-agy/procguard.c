#include "procguard.h"
#include <tlhelp32.h>

// Chờ Windows dọn tiến trình sau khi tắt, trước khi quét lại.
#define KILL_SETTLE_MS 800

bool guard_resolve_path(const WCHAR *path, WCHAR *out, DWORD cap) {
    if (cap == 0) return false;
    out[0] = 0;
    // Mở chỉ để hỏi tên (không quyền đọc/ghi); FILE_FLAG_BACKUP_SEMANTICS để mở được cả thư mục.
    HANDLE h = CreateFileW(path, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                           FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD n = GetFinalPathNameByHandleW(h, out, cap, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    CloseHandle(h);
    if (n == 0 || n >= cap) {
        out[0] = 0;
        return false;
    }
    return true;
}

bool guard_roots_from_env(GuardRoots *roots) {
    WCHAR base[MAX_PATH];
    roots->agy_dir[0] = 0;
    roots->antigravity_dir[0] = 0;
    roots->agy_real[0] = 0;
    roots->antigravity_real[0] = 0;
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", base, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return false;
    if (!w_copy(roots->agy_dir, MAX_PATH, base) || !w_cat(roots->agy_dir, MAX_PATH, L"\\agy\\bin") ||
        !w_copy(roots->antigravity_dir, MAX_PATH, base) ||
        !w_cat(roots->antigravity_dir, MAX_PATH, L"\\Programs\\Antigravity")) {
        return false;
    }
    // Thư mục chưa cài thì không giải được: để rỗng, khi đó chỉ so với cách viết ở trên.
    guard_resolve_path(roots->agy_dir, roots->agy_real, MAX_PATH);
    guard_resolve_path(roots->antigravity_dir, roots->antigravity_real, MAX_PATH);
    return true;
}

static const WCHAR *skip_prefix(const WCHAR *s, const WCHAR *prefix) {
    const WCHAR *p = s;
    for (; *prefix; p++, prefix++) {
        if (*p != *prefix) return s;
    }
    return p;
}

// Bỏ tiền tố \\?\ (và \\?\UNC\) của đường dẫn dạng verbatim.
static const WCHAR *strip_verbatim(const WCHAR *s) {
    const WCHAR *p = skip_prefix(s, L"\\\\?\\UNC\\");
    return p != s ? p : skip_prefix(s, L"\\\\?\\");
}

// Thành phần đường dẫn kế tiếp, bỏ qua dấu phân cách thừa và ".". false khi hết.
static bool next_component(const WCHAR **cursor, const WCHAR **start, size_t *len) {
    const WCHAR *p = *cursor;
    for (;;) {
        while (*p == L'/' || *p == L'\\') p++;
        if (!*p) {
            *cursor = p;
            return false;
        }
        const WCHAR *s = p;
        while (*p && *p != L'/' && *p != L'\\') p++;
        if (p - s == 1 && *s == L'.') continue;
        *start = s;
        *len = (size_t)(p - s);
        *cursor = p;
        return true;
    }
}

bool path_starts_with(const WCHAR *path, const WCHAR *prefix) {
    const WCHAR *a = strip_verbatim(path);
    const WCHAR *b = strip_verbatim(prefix);
    int matched = 0;
    for (;;) {
        const WCHAR *as, *bs;
        size_t al, bl;
        if (!next_component(&b, &bs, &bl)) return matched > 0; // prefix rỗng không khớp gì
        if (!next_component(&a, &as, &al) || al != bl) return false;
        for (size_t i = 0; i < al; i++) {
            if (w_lower_ascii(as[i]) != w_lower_ascii(bs[i])) return false;
        }
        matched++;
    }
}

static bool slice_ieq(const WCHAR *s, size_t len, const WCHAR *literal) {
    size_t i = 0;
    for (; i < len && literal[i]; i++) {
        if (w_lower_ascii(s[i]) != w_lower_ascii(literal[i])) return false;
    }
    return i == len && literal[i] == 0;
}

static void trim_slice(const WCHAR **s, size_t *len) {
    while (*len && w_is_space(**s)) {
        (*s)++;
        (*len)--;
    }
    while (*len && w_is_space((*s)[*len - 1])) (*len)--;
}

static bool is_agy_name(const WCHAR *s, size_t len) {
    return slice_ieq(s, len, L"agy.exe") || slice_ieq(s, len, L"agy");
}

static bool is_antigravity_name(const WCHAR *s, size_t len) {
    return slice_ieq(s, len, L"antigravity.exe") || slice_ieq(s, len, L"antigravity") ||
           slice_ieq(s, len, L"language_server.exe") || slice_ieq(s, len, L"language_server");
}

typedef bool (*NameTest)(const WCHAR *s, size_t len);

// Cả tên tiến trình lẫn tên file exe (nếu có) đều phải thuộc nhóm tên cho phép.
static bool names_match(const WCHAR *name, const WCHAR *exe, NameTest is_name) {
    const WCHAR *n = name;
    size_t n_len = w_len(name);
    trim_slice(&n, &n_len);

    const WCHAR *f = exe + w_len(exe);
    size_t f_len = 0;
    while (f > exe && f[-1] != L'\\' && f[-1] != L'/') {
        f--;
        f_len++;
    }
    trim_slice(&f, &f_len);

    if (n_len && !is_name(n, n_len)) return false;
    if (f_len && !is_name(f, f_len)) return false;
    return is_name(n, n_len) || is_name(f, f_len);
}

// exe nằm dưới thư mục cài đặt, theo cách viết từ %LOCALAPPDATA% hoặc theo đường dẫn thật của nó.
static bool under_root(const WCHAR *exe, const WCHAR *root, const WCHAR *real_root) {
    return path_starts_with(exe, root) || (real_root[0] && path_starts_with(exe, real_root));
}

// Tiến trình không đọc được đường dẫn exe thì bỏ qua (giữ đúng hành vi của bản Rust): tên
// "language_server.exe" là tên chung, không đủ để coi là của Antigravity.
static bool is_blocker(const ProcSample *p, const GuardRoots *roots, u32 self_pid) {
    if (p->pid == self_pid || !p->exe) return false;
    return (names_match(p->name, p->exe, is_agy_name) && under_root(p->exe, roots->agy_dir, roots->agy_real)) ||
           (names_match(p->name, p->exe, is_antigravity_name) &&
            under_root(p->exe, roots->antigravity_dir, roots->antigravity_real));
}

// Chèn có sắp xếp theo PID; đầy thì bỏ mục PID lớn nhất nhưng vẫn đếm vào total.
static void list_add(ProcList *list, u32 pid, uint64_t started_at, const WCHAR *name) {
    list->total++;
    int pos = list->count;
    while (pos > 0 && list->items[pos - 1].pid > pid) pos--;
    if (pos >= PROC_LIST_CAP) return;
    int last = list->count < PROC_LIST_CAP ? list->count : PROC_LIST_CAP - 1;
    for (int i = last; i > pos; i--) list->items[i] = list->items[i - 1];
    list->items[pos].pid = pid;
    list->items[pos].started_at = started_at;
    w_copy(list->items[pos].name, PROC_NAME_CAP, name);
    if (list->count < PROC_LIST_CAP) list->count++;
}

void find_blockers(const ProcSample *samples, int n, const GuardRoots *roots, u32 self_pid, ProcList *out) {
    *out = (ProcList){0};
    for (int i = 0; i < n; i++) {
        if (is_blocker(&samples[i], roots, self_pid)) list_add(out, samples[i].pid, 0, samples[i].name);
    }
}

static bool query_executable(HANDLE process, WCHAR exe[1024]) {
    DWORD length = 1024;
    if (!QueryFullProcessImageNameW(process, 0, exe, &length)) return false;
    WCHAR resolved[1024];
    if (guard_resolve_path(exe, resolved, (DWORD)COUNT_OF(resolved))) w_copy(exe, 1024, resolved);
    return true;
}

static bool read_start_time(HANDLE process, uint64_t *started_at) {
    FILETIME start, exit_time, kernel, user;
    if (!GetProcessTimes(process, &start, &exit_time, &kernel, &user)) return false;
    *started_at = ((uint64_t)start.dwHighDateTime << 32) | start.dwLowDateTime;
    return *started_at != 0;
}

void running_blockers(const GuardRoots *roots, ProcList *out) {
    *out = (ProcList){0};
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) {
        out->scan_failed = true;
        return;
    }
    const u32 self_pid = GetCurrentProcessId();
    PROCESSENTRY32W entry = {0};
    entry.dwSize = sizeof(entry);
    if (!Process32FirstW(snap, &entry)) {
        out->scan_failed = true;
        CloseHandle(snap);
        return;
    }
    do {
        const WCHAR *name = entry.szExeFile;
        size_t name_len = w_len(name);
        trim_slice(&name, &name_len);
        if (!is_agy_name(name, name_len) && !is_antigravity_name(name, name_len)) continue;

        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
        if (!process) {
            if (GetLastError() != ERROR_INVALID_PARAMETER) out->scan_failed = true;
            continue;
        }
        WCHAR exe[1024];
        if (!query_executable(process, exe)) {
            DWORD status;
            if (!GetExitCodeProcess(process, &status) || status == STILL_ACTIVE) out->scan_failed = true;
        } else {
            ProcSample sample = {entry.th32ProcessID, entry.szExeFile, exe};
            if (is_blocker(&sample, roots, self_pid)) {
                uint64_t started_at;
                if (read_start_time(process, &started_at)) {
                    list_add(out, entry.th32ProcessID, started_at, entry.szExeFile);
                } else {
                    out->scan_failed = true;
                }
            }
        }
        CloseHandle(process);
    } while (Process32NextW(snap, &entry));
    if (GetLastError() != ERROR_NO_MORE_FILES) out->scan_failed = true;
    CloseHandle(snap);
}

bool process_lists_match(const ProcList *approved, const ProcList *current) {
    if (approved->scan_failed || current->scan_failed || approved->count != approved->total ||
        current->count != current->total || approved->count != current->count) return false;
    for (int i = 0; i < current->count; i++) {
        const ProcInfo *left = &approved->items[i];
        const ProcInfo *right = &current->items[i];
        if (left->pid != right->pid || !left->started_at || left->started_at != right->started_at ||
            !w_ieq_ascii(left->name, right->name)) return false;
    }
    return true;
}

bool stop_confirmed_blockers(const GuardRoots *roots, const ProcList *approved, ProcList *remaining) {
    running_blockers(roots, remaining);
    if (remaining->count == 0 || !process_lists_match(approved, remaining)) return false;

    // Verify each process on the same handle that is used to terminate it, so PID reuse cannot select another process.
    HANDLE handles[PROC_LIST_CAP];
    int count = 0;
    bool exact = true;
    for (int i = 0; i < approved->count; i++) {
        const ProcInfo *item = &approved->items[i];
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
                                     FALSE, item->pid);
        if (!process) {
            exact = false;
            break;
        }
        handles[count++] = process;
        WCHAR exe[1024];
        uint64_t started_at;
        ProcSample sample = {item->pid, item->name, exe};
        if (!query_executable(process, exe) || !is_blocker(&sample, roots, GetCurrentProcessId()) ||
            !read_start_time(process, &started_at) || item->started_at != started_at ||
            WaitForSingleObject(process, 0) != WAIT_TIMEOUT) {
            exact = false;
            break;
        }
    }
    if (exact) {
        running_blockers(roots, remaining);
        exact = process_lists_match(approved, remaining);
    }
    if (exact) {
        for (int i = 0; i < count; i++) TerminateProcess(handles[i], 1);
        WaitForMultipleObjects((DWORD)count, handles, TRUE, KILL_SETTLE_MS);
    }
    for (int i = 0; i < count; i++) CloseHandle(handles[i]);
    running_blockers(roots, remaining);
    return exact;
}
