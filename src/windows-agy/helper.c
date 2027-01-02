#include "cred.h"
#include "json.h"
#include <stdio.h>
#include <string.h>

#define REQUEST_CAP (128 * 1024)
#define RESPONSE_CAP (192 * 1024)

#define OWN_MUTEX L"Local\\TokenMonitor.AgySwitcher"
#define LEGACY_MUTEX L"Local\\AGYSwitcher.Native"
#define OWN_VAULT_PREFIX L"token-monitor:agy-unified:"

typedef struct CommandResult {
    const char *code;
    bool rolled_back;
} CommandResult;

static const char *error_code(Err err) {
    switch (err) {
        case ERR_OK: return NULL;
        case ERR_IO: return "io";
        case ERR_CRED: return "credential";
        case ERR_BAD_CREDENTIAL: return "badCredential";
        case ERR_NOT_FOUND: return "notFound";
        case ERR_VERIFY:
        case ERR_SWITCH_FAILED: return "switchFailed";
        case ERR_OWNERSHIP: return "ownershipRequired";
        case ERR_PENDING_BACKUP: return "pendingBackup";
        case ERR_DUPLICATE: return "duplicate";
        case ERR_FULL: return "full";
        case ERR_INVALID: return "invalid";
        case ERR_OAUTH_REQUIRED: return "oauthRequired";
        case ERR_METADATA_AFTER_SWITCH: return "metadataAfterSwitch";
    }
    return "io";
}

static bool decode_text(JsonVal value, WCHAR *out, int cap) {
    int n = json_string(value, out, cap);
    return n >= 0 && (size_t)n == w_len(out);
}

static bool text_field(JsonVal request, const char *field, WCHAR *out, int cap) {
    JsonVal value;
    return json_get(request, field, &value) && decode_text(value, out, cap);
}

static bool email_is_displayable(const WCHAR *email) {
    const WCHAR *separator = NULL;
    for (const WCHAR *p = email; *p; p++) {
        if (w_is_space(*p) || *p < 0x20 || *p == 0x7f) return false;
        if (*p == L'@') {
            if (p == email || separator) return false;
            separator = p;
        }
    }
    return separator && separator[1];
}

static bool oauth_contains(const void *context, const WCHAR *email) {
    const JsonVal *oauth = context;
    if (!email_is_displayable(email)) return false;
    JsonVal cursor = {0}, value;
    while (json_next(*oauth, &cursor, &value)) {
        WCHAR candidate[EMAIL_CAP];
        if (decode_text(value, candidate, (int)COUNT_OF(candidate)) && same_account(email, candidate)) return true;
    }
    return false;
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

static const char *switch_account(const SwitchEnv *env, Store *store, const WCHAR *id,
                                  JsonVal oauth, CommandResult *result) {
    const Account *account = store_get(store, id);
    if (!account) return "notFound";
    if (!oauth_contains(&oauth, account->email)) return "oauthRequired";

    SwitchResult switched;
    switch_to(env, store, id, &switched);
    result->rolled_back = switched.rolled_back;
    return error_code(switched.err);
}

static const char *execute_command(const SwitchEnv *env, Store *store,
                                   const WCHAR *command, JsonVal request, JsonVal oauth, CommandResult *result) {
    if (w_eq(command, L"status")) return NULL;

    if (w_eq(command, L"capture")) {
        return error_code(switch_capture_current(env, store, oauth_contains, &oauth, NULL));
    }

    WCHAR id[ID_CAP];
    if (!text_field(request, "id", id, ID_CAP) || !account_id_valid(id) || w_eq(id, STORE_RESERVED_ID)) {
        return "invalid";
    }
    if (w_eq(command, L"remove")) return error_code(switch_remove(env, store, id));
    if (w_eq(command, L"switch")) {
        return switch_account(env, store, id, oauth, result);
    }
    return "invalid";
}

static const char *run_request(JsonVal request, Store *store, LiveInfo *live, CommandResult *result) {
    WCHAR command[16], path[MAX_PATH];
    JsonVal oauth;
    if (!text_field(request, "command", command, (int)COUNT_OF(command))) return "invalid";

    if (!text_field(request, "storePath", path, MAX_PATH) || !path[0] ||
        !json_get(request, "oauthEmails", &oauth) || json_type(oauth) != JSON_ARRAY) return "invalid";

    bool occupied;
    HANDLE own_lock = take_exclusive_name(OWN_MUTEX, &occupied);
    if (!own_lock) return "io";

    HANDLE legacy_lock = NULL;
    if (w_eq(command, L"switch")) {
        legacy_lock = take_exclusive_name(LEGACY_MUTEX, &occupied);
        if (!legacy_lock) {
            CloseHandle(own_lock);
            return occupied ? "legacyRunning" : "io";
        }
    }

    const char *code = NULL;
    {
        code = error_code(store_open(store, path));
        if (!code) {
            WinEnv win = { CRED_LIVE_TARGET, OWN_VAULT_PREFIX };
            SwitchEnv env = {0};
            cred_env_init(&env, &win);
            code = execute_command(&env, store, command, request, oauth, result);
            if (!code) {
                Err status = switch_read_live(&env, store, live);
                if (status != ERR_OK) code = w_eq(command, L"switch") ? "metadataAfterSwitch" : error_code(status);
            }
        }
    }
    if (legacy_lock) CloseHandle(legacy_lock);
    CloseHandle(own_lock);
    return code;
}

static void out_nullable_text(Out *out, const WCHAR *text) {
    if (*text) out_json_string(out, text);
    else OUT_LIT(out, "null");
}

static void write_error_json(Out *out, const CommandResult *result) {
    OUT_LIT(out, "{\"ok\":false,\"code\":\"");
    out_bytes(out, result->code, strlen(result->code));
    OUT_LIT(out, "\"");
    if (strcmp(result->code, "switchFailed") == 0) {
        if (result->rolled_back) OUT_LIT(out, ",\"rolledBack\":true");
        else OUT_LIT(out, ",\"rolledBack\":false");
    }
    OUT_LIT(out, "}\n");
}

static void write_success_json(Out *out, const Store *store, const LiveInfo *live) {
    OUT_LIT(out, "{\"ok\":true,\"accounts\":[");
    for (int i = 0; i < store->state.count; i++) {
        const Account *row = &store->state.accounts[i];
        if (i > 0) OUT_LIT(out, ",");
        OUT_LIT(out, "{\"id\":");
        out_json_string(out, row->id);
        OUT_LIT(out, ",\"email\":");
        out_json_string(out, row->email);
        OUT_LIT(out, ",\"label\":");
        out_json_string(out, row->label);
        if (row->plan == PLAN_ULTRA) OUT_LIT(out, ",\"plan\":\"ultra\"");
        else if (row->plan == PLAN_PRO) OUT_LIT(out, ",\"plan\":\"pro\"");
        else OUT_LIT(out, ",\"plan\":null");
        OUT_LIT(out, ",\"resetAt\":");
        out_nullable_text(out, row->exhausted ? row->reset_at : L"");
        OUT_LIT(out, ",\"lastUsedAt\":");
        out_nullable_text(out, row->last_used_at);
        OUT_LIT(out, "}");
    }
    OUT_LIT(out, "],\"liveEmail\":");
    out_nullable_text(out, email_is_displayable(live->email) ? live->email : L"");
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
    Store *store = mem_alloc(sizeof(*store));
    Out out = {0};
    out.cap = RESPONSE_CAP;
    out.buf = mem_alloc(out.cap);
    LiveInfo live = {0};
    CommandResult result = {0};
    size_t len = 0;
    JsonVal root;
    if (!request || !store || !out.buf) {
        result.code = "io";
    } else if (arg[0] || !read_request(request, &len) || !json_parse(request, len, &root)) {
        result.code = "invalid";
    } else {
        result.code = run_request(root, store, &live, &result);
    }

    if (request) mem_wipe(request, REQUEST_CAP);
    mem_free(request);
    if (out.buf) {
        if (result.code) write_error_json(&out, &result);
        else write_success_json(&out, store, &live);
    }
    mem_free(store);

    static const char fallback[] = "{\"ok\":false,\"code\":\"io\"}\n";
    bool sent = out.buf && !out.overflow ? write_response(out.buf, out.len) :
        write_response(fallback, sizeof(fallback) - 1);
    mem_free(out.buf);
    return sent ? 0 : 1;
}
