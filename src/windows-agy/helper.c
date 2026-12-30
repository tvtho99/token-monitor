#include "json.h"
#include "procguard.h"
#include <stdio.h>
#include <string.h>

#define REQUEST_CAP (64 * 1024)
#define RESPONSE_CAP (64 * 1024)

#define OWN_MUTEX L"Local\\TokenMonitor.AgySwitcher"
#define LEGACY_MUTEX L"Local\\AGYSwitcher.Native"

typedef struct CommandResult {
    const char *code;
    ProcList blockers;
} CommandResult;

typedef struct ProcGuardOps {
    void (*scan)(const GuardRoots *roots, ProcList *out);
    bool (*stop)(const GuardRoots *roots, const ProcList *approved, ProcList *remaining);
} ProcGuardOps;

static bool decode_text(JsonVal value, WCHAR *out, int cap) {
    int n = json_string(value, out, cap);
    return n >= 0 && (size_t)n == w_len(out);
}

static bool text_field(JsonVal request, const char *field, WCHAR *out, int cap) {
    JsonVal value;
    return json_get(request, field, &value) && decode_text(value, out, cap);
}

static HANDLE take_exclusive_name(const WCHAR *name, bool *occupied) {
    SetLastError(ERROR_SUCCESS);
    HANDLE lock = CreateMutexW(NULL, FALSE, name);
    DWORD code = GetLastError();
    *occupied = code == ERROR_ALREADY_EXISTS;
    if (*occupied && lock) {
        CloseHandle(lock);
        lock = NULL;
    }
    return lock;
}

static bool parse_pid(JsonVal value, u32 *out) {
    if (json_type(value) != JSON_NUMBER) return false;
    uint64_t pid = 0;
    for (const char *p = value.p; p < value.end; p++) {
        if (*p < '0' || *p > '9') return false;
        pid = pid * 10 + (uint64_t)(*p - '0');
        if (pid > UINT32_MAX) return false;
    }
    *out = (u32)pid;
    return *out != 0;
}

static bool parse_started_at(const WCHAR *text, uint64_t *out) {
    if (w_len(text) != 16) return false;
    *out = 0;
    for (const WCHAR *p = text; *p; p++) {
        int digit = *p >= L'0' && *p <= L'9' ? *p - L'0' : *p - L'a' + 10;
        if (!(*p >= L'0' && *p <= L'9') && !(*p >= L'a' && *p <= L'f')) return false;
        *out = (*out << 4) | (uint64_t)digit;
    }
    return *out != 0;
}

static bool parse_blockers(JsonVal array, ProcList *approved) {
    if (json_type(array) != JSON_ARRAY) return false;
    JsonVal cursor = {0}, row;
    u32 last_pid = 0;
    while (json_next(array, &cursor, &row)) {
        if (approved->count == PROC_LIST_CAP) return false;
        ProcInfo *item = &approved->items[approved->count];
        JsonVal pid;
        WCHAR time[17];
        if (!json_get(row, "pid", &pid) || !parse_pid(pid, &item->pid) || item->pid <= last_pid ||
            !text_field(row, "name", item->name, PROC_NAME_CAP) || !item->name[0] ||
            !text_field(row, "startedAt", time, (int)COUNT_OF(time)) ||
            !parse_started_at(time, &item->started_at)) return false;
        last_pid = item->pid;
        approved->count++;
    }
    approved->total = approved->count;
    return approved->count > 0;
}

static const char *stop_blockers_with_ops(const ProcGuardOps *ops, const GuardRoots *roots, bool roots_ready,
                                          JsonVal request, CommandResult *result) {
    if (!roots_ready) return "processScanFailed";
    JsonVal confirmed;
    if (json_get(request, "approvedBlockers", &confirmed)) {
        ProcList approved = {0};
        if (!parse_blockers(confirmed, &approved)) return "invalid";
        bool stopped = ops->stop(roots, &approved, &result->blockers);
        if (result->blockers.scan_failed) return "processScanFailed";
        if (!stopped || result->blockers.total > 0) return "processesChanged";
        return NULL;
    }
    ops->scan(roots, &result->blockers);
    if (result->blockers.scan_failed) return "processScanFailed";
    return result->blockers.total > 0 ? "blocked" : NULL;
}

static const char *run_request(JsonVal request, CommandResult *result) {
    WCHAR command[16];
    if (!text_field(request, "command", command, (int)COUNT_OF(command)) || !w_eq(command, L"stopBlockers")) {
        return "invalid";
    }

    bool occupied;
    HANDLE own_lock = take_exclusive_name(OWN_MUTEX, &occupied);
    if (!own_lock) return "io";

    HANDLE legacy_lock = take_exclusive_name(LEGACY_MUTEX, &occupied);
    if (!legacy_lock) {
        CloseHandle(own_lock);
        return occupied ? "legacyRunning" : "io";
    }

    GuardRoots roots = {0};
    bool roots_ready = guard_roots_from_env(&roots);
    ProcGuardOps ops = { running_blockers, stop_confirmed_blockers };
    const char *code = stop_blockers_with_ops(&ops, &roots, roots_ready, request, result);

    CloseHandle(legacy_lock);
    CloseHandle(own_lock);
    return code;
}

static void out_number(Out *out, unsigned value) {
    char digits[16];
    int count = snprintf(digits, sizeof(digits), "%u", value);
    if (count > 0) out_bytes(out, digits, (size_t)count);
}

static void write_error_json(Out *out, const CommandResult *result) {
    OUT_LIT(out, "{\"ok\":false,\"code\":\"");
    out_bytes(out, result->code, strlen(result->code));
    OUT_LIT(out, "\"");
    const ProcList *list = &result->blockers;
    if (!list->scan_failed && list->count > 0 && list->count == list->total &&
        (strcmp(result->code, "blocked") == 0 || strcmp(result->code, "processesChanged") == 0)) {
        OUT_LIT(out, ",\"blockers\":[");
        for (int i = 0; i < list->count; i++) {
            const ProcInfo *item = &list->items[i];
            if (i > 0) OUT_LIT(out, ",");
            OUT_LIT(out, "{\"pid\":");
            out_number(out, item->pid);
            OUT_LIT(out, ",\"name\":");
            out_json_string(out, item->name);
            OUT_LIT(out, ",\"startedAt\":\"");
            char timestamp[17];
            snprintf(timestamp, sizeof(timestamp), "%016llx", (unsigned long long)item->started_at);
            out_bytes(out, timestamp, 16);
            OUT_LIT(out, "\"}");
        }
        OUT_LIT(out, "]");
    }
    OUT_LIT(out, "}\n");
}

static bool read_request(char *buffer, size_t *len) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    while (*len < REQUEST_CAP) {
        DWORD got = 0;
        if (!ReadFile(input, buffer + *len, (DWORD)(REQUEST_CAP - *len), &got, NULL)) {
            return GetLastError() == ERROR_BROKEN_PIPE;
        }
        if (got == 0) return true;
        *len += got;
    }
    return false;
}

static bool write_response(const char *bytes, size_t len) {
    DWORD written = 0;
    return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), bytes, (DWORD)len, &written, NULL) && written == len;
}

int WINAPI wWinMain(HINSTANCE module, HINSTANCE previous, WCHAR *arg, int show) {
    (void)module;
    (void)previous;
    (void)show;
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
    char *request = mem_alloc(REQUEST_CAP);
    Out out = {0};
    out.cap = RESPONSE_CAP;
    out.buf = mem_alloc(out.cap);
    CommandResult result = {0};
    size_t len = 0;
    JsonVal root;
    if (!request || !out.buf) {
        result.code = "io";
    } else if (arg[0] || !read_request(request, &len) || !json_parse(request, len, &root)) {
        result.code = "invalid";
    } else {
        result.code = run_request(root, &result);
    }

    if (request) mem_wipe(request, REQUEST_CAP);
    mem_free(request);
    if (out.buf) {
        if (result.code) write_error_json(&out, &result);
        else OUT_LIT(&out, "{\"ok\":true,\"blockers\":[]}\n");
    }

    static const char fallback[] = "{\"ok\":false,\"code\":\"io\"}\n";
    bool sent = out.buf && !out.overflow ? write_response(out.buf, out.len) :
        write_response(fallback, sizeof(fallback) - 1);
    mem_free(out.buf);
    return sent ? 0 : 1;
}
