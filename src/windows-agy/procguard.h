// procguard.h - phát hiện (và khi user yêu cầu thì tắt) agy/Antigravity đang chạy.
// Tiến trình còn sống giữ token cũ trong bộ nhớ và sẽ ghi đè credential sau khi switch,
// nên switch bị chặn cho tới khi chúng đóng hết. So khớp theo ĐƯỜNG DẪN exe, không chỉ theo tên.
#ifndef AGY_PROCGUARD_H
#define AGY_PROCGUARD_H
#include "base.h"

#define PROC_NAME_CAP 64
#define PROC_LIST_CAP 16

typedef struct ProcInfo {
    u32 pid;
    uint64_t started_at;
    WCHAR name[PROC_NAME_CAP];
} ProcInfo;

// Blocker để hiển thị: giữ PROC_LIST_CAP mục có PID nhỏ nhất (đã sắp xếp); total đếm tất cả.
typedef struct ProcList {
    ProcInfo items[PROC_LIST_CAP];
    int count;
    int total;
    bool scan_failed;
} ProcList;

typedef struct GuardRoots {
    WCHAR agy_dir[MAX_PATH];         // %LOCALAPPDATA%\agy\bin
    WCHAR antigravity_dir[MAX_PATH]; // %LOCALAPPDATA%\Programs\Antigravity
    // Đường dẫn thật của hai thư mục trên (đã giải junction / symlink / tên 8.3); "" nếu chưa cài.
    // Windows báo đường dẫn exe ở dạng đã giải, nên phải so với cả dạng này.
    WCHAR agy_real[MAX_PATH];
    WCHAR antigravity_real[MAX_PATH];
} GuardRoots;

typedef struct ProcSample {
    u32 pid;
    const WCHAR *name;
    const WCHAR *exe; // NULL = không đọc được đường dẫn
} ProcSample;

// false nếu không xác định được %LOCALAPPDATA% (khi đó phải từ chối switch: fail closed).
bool guard_roots_from_env(GuardRoots *roots);
// So theo từng thành phần đường dẫn, không phân biệt hoa thường ASCII, chấp nhận cả / và \.
bool path_starts_with(const WCHAR *path, const WCHAR *prefix);
// Đường dẫn thật của một file/thư mục đang tồn tại. false (và out = "") nếu không mở được.
bool guard_resolve_path(const WCHAR *path, WCHAR *out, DWORD cap);
// Hàm thuần để test: lọc blocker từ danh sách mẫu.
void find_blockers(const ProcSample *samples, int n, const GuardRoots *roots, u32 self_pid, ProcList *out);
void running_blockers(const GuardRoots *roots, ProcList *out);
bool process_lists_match(const ProcList *approved, const ProcList *current);
// Returns false if the confirmation became stale before any processes were stopped.
bool stop_confirmed_blockers(const GuardRoots *roots, const ProcList *approved, ProcList *remaining);

#endif
