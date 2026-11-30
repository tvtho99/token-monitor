#include "store.h"
#include "json.h"
#include <string.h>

// Lớn hơn mức này thì chắc chắn không phải accounts.json hợp lệ.
#define MAX_FILE_BYTES (4 * 1024 * 1024)

bool account_id_valid(const WCHAR *id) {
    size_t n = 0;
    for (; id[n]; n++) {
        WCHAR c = id[n];
        if (n >= 64) return false;
        if (!((c >= L'a' && c <= L'z') || (c >= L'0' && c <= L'9') || c == L'_' || c == L'-')) return false;
    }
    return n > 0;
}

// --- đọc ---

// Đọc cả file vào vùng nhớ mem_alloc (người gọi mem_free).
static bool read_file(const WCHAR *path, char **out, size_t *len) {
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return false;
    char *buf = NULL;
    bool ok = false;
    LARGE_INTEGER size;
    if (GetFileSizeEx(h, &size) && size.QuadPart >= 0 && size.QuadPart <= MAX_FILE_BYTES) {
        DWORD want = (DWORD)size.QuadPart;
        DWORD got = 0;
        buf = mem_alloc((size_t)want + 1);
        ok = buf && ReadFile(h, buf, want, &got, NULL) && got == want;
        if (ok) *len = want;
    }
    CloseHandle(h);
    if (!ok) {
        mem_free(buf);
        return false;
    }
    *out = buf;
    return true;
}

// Đọc một field chuỗi. Không bắt buộc: thiếu hoặc null thì dst = "".
// truncate: dài quá chỗ chứa thì cắt bớt (chỉ dùng cho chữ hiển thị); ngược lại coi là file sai.
static bool read_string(JsonVal obj, const char *key, WCHAR *dst, int cap, bool required, bool truncate) {
    JsonVal v;
    dst[0] = 0;
    if (!json_get(obj, key, &v) || json_type(v) == JSON_NULL) return !required;
    if (json_type(v) != JSON_STRING) return false;
    int count = json_string(v, dst, cap);
    if (count >= 0) return (size_t)count == w_len(dst);
    if (!truncate) return false;
    WCHAR big[1024];
    count = json_string(v, big, (int)COUNT_OF(big));
    if (count < 0 || (size_t)count != w_len(big)) return false;
    w_copy(dst, (size_t)cap, big);
    return true;
}

// Cùng quy tắc với serde bên bản Tauri: thiếu field bắt buộc hoặc sai kiểu là lỗi, field lạ thì bỏ qua.
// `quota` (cache của bản Tauri) không còn dùng nên cũng bị bỏ qua.
static bool parse_account(JsonVal obj, Account *a) {
    WCHAR plan[8];
    WCHAR state[16];
    JsonVal v, manual;
    memset(a, 0, sizeof(*a));
    if (json_type(obj) != JSON_OBJECT) return false;
    if (!read_string(obj, "id", a->id, ID_CAP, true, false) || !account_id_valid(a->id)) return false;
    if (w_eq(a->id, STORE_RESERVED_ID)) return false;
    if (!read_string(obj, "label", a->label, LABEL_CAP, true, true)) return false;
    if (!read_string(obj, "email", a->email, EMAIL_CAP, true, false)) return false;
    if (!read_string(obj, "plan", plan, (int)COUNT_OF(plan), true, false)) return false;
    if (w_eq(plan, L"ultra")) a->plan = PLAN_ULTRA;
    else if (w_eq(plan, L"pro")) a->plan = PLAN_PRO;
    else if (w_eq(plan, L"unknown")) a->plan = PLAN_UNKNOWN;
    else return false;
    if (!json_get(obj, "ownershipConfirmed", &v) || !json_bool(v, &a->ownership_confirmed)) return false;
    if (!json_get(obj, "manualStatus", &manual) || json_type(manual) != JSON_OBJECT) return false;
    if (!read_string(manual, "state", state, (int)COUNT_OF(state), true, false)) return false;
    if (w_eq(state, L"exhausted")) a->exhausted = true;
    else if (!w_eq(state, L"ok")) return false;
    if (!read_string(manual, "resetAt", a->reset_at, TIME_CAP, false, false)) return false;
    if (!read_string(manual, "note", a->note, NOTE_CAP, false, true)) return false;
    if (!read_string(obj, "createdAt", a->created_at, TIME_CAP, true, false)) return false;
    if (!read_string(obj, "lastUsedAt", a->last_used_at, TIME_CAP, false, false)) return false;
    return true;
}

static bool parse_state(const char *text, size_t len, AppState *state) {
    JsonVal root, accounts, item, active;
    JsonVal cursor = {0};
    if (!json_parse(text, len, &root) || json_type(root) != JSON_OBJECT) return false;
    if (!json_get(root, "accounts", &accounts) || json_type(accounts) != JSON_ARRAY) return false;
    while (json_next(accounts, &cursor, &item)) {
        if (state->count >= STORE_MAX_ACCOUNTS) return false;
        Account *a = &state->accounts[state->count];
        if (!parse_account(item, a)) return false;
        // Hai tài khoản trùng id dùng chung một bản lưu: xóa một cái là mất bản lưu của cái kia.
        for (int i = 0; i < state->count; i++) {
            if (w_eq(state->accounts[i].id, a->id)) return false;
        }
        state->count++;
    }
    if (json_get(root, "active", &active) && json_type(active) != JSON_NULL) {
        if (json_string(active, state->active, ID_CAP) < 0) return false;
    }
    return true;
}

Err store_open(Store *store, const WCHAR *path) {
    memset(&store->state, 0, sizeof(store->state));
    store->path[0] = 0;
    if (GetFileAttributesW(path) == INVALID_FILE_ATTRIBUTES) {
        // Chỉ "không có file" mới là store rỗng. Mọi lỗi khác (bị khóa, thiếu quyền, tên sai) là lỗi mở:
        // nếu coi là rỗng thì lần lưu kế tiếp sẽ ghi đè mất danh sách thật.
        DWORD code = GetLastError();
        if (code != ERROR_FILE_NOT_FOUND && code != ERROR_PATH_NOT_FOUND) return ERR_IO;
        return w_copy(store->path, MAX_PATH, path) ? ERR_OK : ERR_IO;
    }
    char *text = NULL;
    size_t len = 0;
    if (!read_file(path, &text, &len)) return ERR_IO;
    bool ok = parse_state(text, len, &store->state);
    mem_free(text);
    if (!ok || !w_copy(store->path, MAX_PATH, path)) {
        // Để path rỗng: mọi lần lưu sau đó sẽ thất bại thay vì ghi đè file hỏng.
        memset(&store->state, 0, sizeof(store->state));
        store->path[0] = 0;
        return ERR_IO;
    }
    return ERR_OK;
}

// --- ghi ---

// Cùng thứ tự field và cách thụt lề với serde_json::to_string_pretty, để bản Tauri vẫn đọc được.
static void serialize(const AppState *state, Out *o) {
    OUT_LIT(o, "{\n  \"accounts\": [");
    for (int i = 0; i < state->count; i++) {
        const Account *a = &state->accounts[i];
        if (i > 0) OUT_LIT(o, ",");
        OUT_LIT(o, "\n    {\n      \"id\": ");
        out_json_string(o, a->id);
        OUT_LIT(o, ",\n      \"label\": ");
        out_json_string(o, a->label);
        OUT_LIT(o, ",\n      \"email\": ");
        out_json_string(o, a->email);
        if (a->plan == PLAN_ULTRA) OUT_LIT(o, ",\n      \"plan\": \"ultra\"");
        else if (a->plan == PLAN_PRO) OUT_LIT(o, ",\n      \"plan\": \"pro\"");
        else OUT_LIT(o, ",\n      \"plan\": \"unknown\"");
        if (a->ownership_confirmed) OUT_LIT(o, ",\n      \"ownershipConfirmed\": true");
        else OUT_LIT(o, ",\n      \"ownershipConfirmed\": false");
        if (a->exhausted) OUT_LIT(o, ",\n      \"manualStatus\": {\n        \"state\": \"exhausted\"");
        else OUT_LIT(o, ",\n      \"manualStatus\": {\n        \"state\": \"ok\"");
        if (a->reset_at[0]) {
            OUT_LIT(o, ",\n        \"resetAt\": ");
            out_json_string(o, a->reset_at);
        }
        if (a->note[0]) {
            OUT_LIT(o, ",\n        \"note\": ");
            out_json_string(o, a->note);
        }
        OUT_LIT(o, "\n      },\n      \"createdAt\": ");
        out_json_string(o, a->created_at);
        if (a->last_used_at[0]) {
            OUT_LIT(o, ",\n      \"lastUsedAt\": ");
            out_json_string(o, a->last_used_at);
        }
        OUT_LIT(o, "\n    }");
    }
    if (state->count > 0) OUT_LIT(o, "\n  ");
    OUT_LIT(o, "],\n  \"active\": ");
    if (state->active[0]) out_json_string(o, state->active);
    else OUT_LIT(o, "null");
    OUT_LIT(o, "\n}\n");
}

// shortcut: creates only the immediate parent directory, extend if nested metadata paths are supported.
static void create_parent_dir(const WCHAR *path) {
    WCHAR dir[MAX_PATH];
    if (!w_copy(dir, MAX_PATH, path)) return;
    size_t cut = 0;
    for (size_t i = 0; dir[i]; i++) {
        if (dir[i] == L'\\' || dir[i] == L'/') cut = i;
    }
    if (cut == 0) return;
    dir[cut] = 0;
    CreateDirectoryW(dir, NULL);
}

// Ghi ra <path>.tmp, đẩy xuống đĩa, rồi đổi tên đè lên <path>: không bao giờ để lại file ghi dở.
static Err write_atomic(const WCHAR *path, const char *data, size_t len) {
    WCHAR tmp[MAX_PATH + 8];
    if (!w_copy(tmp, COUNT_OF(tmp), path) || !w_cat(tmp, COUNT_OF(tmp), L".tmp")) return ERR_IO;
    create_parent_dir(path);
    HANDLE h = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return ERR_IO;
    DWORD written = 0;
    bool ok = WriteFile(h, data, (DWORD)len, &written, NULL) && written == (DWORD)len && FlushFileBuffers(h);
    CloseHandle(h);
    if (ok) ok = MoveFileExW(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
    if (!ok) {
        DeleteFileW(tmp);
        return ERR_IO;
    }
    return ERR_OK;
}

static Err save_state(const WCHAR *path, const AppState *state) {
    if (!path[0]) return ERR_IO;
    Out o = {0};
    // Trường hợp xấu nhất mỗi WCHAR thành 6 byte: ~4,2 KB một tài khoản. Thiếu chỗ thì cờ overflow chặn lại.
    o.cap = 1024 + (size_t)state->count * 5120;
    o.buf = mem_alloc(o.cap);
    if (!o.buf) return ERR_IO;
    serialize(state, &o);
    Err err = o.overflow ? ERR_IO : write_atomic(path, o.buf, o.len);
    mem_free(o.buf);
    return err;
}

// --- thao tác ---

static int index_of(const AppState *state, const WCHAR *id) {
    for (int i = 0; i < state->count; i++) {
        if (w_eq(state->accounts[i].id, id)) return i;
    }
    return -1;
}

const Account *store_get(const Store *store, const WCHAR *id) {
    int i = index_of(&store->state, id);
    return i < 0 ? NULL : &store->state.accounts[i];
}

// Bản sao trên heap để sửa. State thật chỉ được thay sau khi bản sao đã lưu xuống đĩa.
static AppState *clone_state(const Store *store) {
    AppState *next = mem_alloc(sizeof(AppState));
    if (next) *next = store->state;
    return next;
}

static Err commit(Store *store, AppState *next) {
    Err err = save_state(store->path, next);
    if (err == ERR_OK) store->state = *next;
    mem_free(next);
    return err;
}

Err store_add(Store *store, const Account *account) {
    const AppState *state = &store->state;
    if (!account->ownership_confirmed) return ERR_OWNERSHIP;
    if (!account_id_valid(account->id) || w_eq(account->id, STORE_RESERVED_ID)) return ERR_BAD_CREDENTIAL;
    for (int i = 0; i < state->count; i++) {
        if (w_eq(state->accounts[i].id, account->id)) return ERR_DUPLICATE;
        if (w_ieq_ascii(state->accounts[i].email, account->email)) return ERR_DUPLICATE;
    }
    if (state->count >= STORE_MAX_ACCOUNTS) return ERR_FULL;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    next->accounts[next->count++] = *account;
    return commit(store, next);
}

Err store_remove(Store *store, const WCHAR *id) {
    int pos = index_of(&store->state, id);
    if (pos < 0) return ERR_NOT_FOUND;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    for (int i = pos; i + 1 < next->count; i++) next->accounts[i] = next->accounts[i + 1];
    next->count--;
    memset(&next->accounts[next->count], 0, sizeof(Account));
    if (w_eq(next->active, id)) next->active[0] = 0;
    return commit(store, next);
}

Err store_set_active(Store *store, const WCHAR *id) {
    const WCHAR *target = id ? id : L"";
    if (w_eq(store->state.active, target)) return ERR_OK;
    if (w_len(target) >= ID_CAP) return ERR_INVALID;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    w_copy(next->active, ID_CAP, target);
    return commit(store, next);
}

Err store_set_switched(Store *store, const WCHAR *id, const WCHAR *timestamp) {
    int pos = index_of(&store->state, id);
    if (pos < 0) return ERR_NOT_FOUND;
    if (w_len(timestamp) >= TIME_CAP) return ERR_INVALID;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    w_copy(next->active, ID_CAP, id);
    w_copy(next->accounts[pos].last_used_at, TIME_CAP, timestamp);
    return commit(store, next);
}

Err store_touch_last_used(Store *store, const WCHAR *id, const WCHAR *timestamp) {
    int pos = index_of(&store->state, id);
    if (pos < 0) return ERR_NOT_FOUND;
    if (w_len(timestamp) >= TIME_CAP) return ERR_INVALID;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    w_copy(next->accounts[pos].last_used_at, TIME_CAP, timestamp);
    return commit(store, next);
}

Err store_set_label(Store *store, const WCHAR *id, const WCHAR *label) {
    int pos = id ? index_of(&store->state, id) : -1;
    if (pos < 0) return ERR_NOT_FOUND;
    WCHAR clean[LABEL_CAP];
    if (!label || !w_copy(clean, LABEL_CAP, label)) return ERR_INVALID;
    w_trim(clean);
    if (!clean[0]) return ERR_INVALID;
    if (w_eq(store->state.accounts[pos].label, clean)) return ERR_OK;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    w_copy(next->accounts[pos].label, LABEL_CAP, clean);
    return commit(store, next);
}

Err store_set_manual(Store *store, const WCHAR *id, bool exhausted, const WCHAR *reset_at) {
    int pos = index_of(&store->state, id);
    if (pos < 0) return ERR_NOT_FOUND;
    if (reset_at && w_len(reset_at) >= TIME_CAP) return ERR_INVALID;
    AppState *next = clone_state(store);
    if (!next) return ERR_IO;
    Account *a = &next->accounts[pos];
    a->exhausted = exhausted;
    // "còn quota" không mang giờ reset
    w_copy(a->reset_at, TIME_CAP, (exhausted && reset_at) ? reset_at : L"");
    a->note[0] = 0;
    return commit(store, next);
}
