#include "cred.h"
#include <wincred.h>
#include <string.h>

// SECRET_MAX = 2560 = 5*512 là giới hạn blob thật của Windows 7 trở lên. Không dùng macro
// CRED_MAX_CREDENTIAL_BLOB_SIZE vì header của MinGW còn ghi giá trị cũ (512).

static u32 g_last_error;

u32 cred_last_error(void) {
    return g_last_error;
}

// Đọc generic credential. 1 = có, 0 = không có, -1 = lỗi. out/user/persist có thể NULL.
static int read_cred(const WCHAR *target, Secret *out, WCHAR *user, size_t user_cap, DWORD *persist) {
    PCREDENTIALW cred = NULL;
    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, &cred)) {
        DWORD code = GetLastError();
        if (code == ERROR_NOT_FOUND) return 0;
        g_last_error = code;
        return -1;
    }
    int result = 1;
    if (cred->CredentialBlobSize > SECRET_MAX) {
        g_last_error = ERROR_INVALID_DATA;
        result = -1;
    } else {
        if (out) {
            if (cred->CredentialBlobSize) memcpy(out->bytes, cred->CredentialBlob, cred->CredentialBlobSize);
            out->len = cred->CredentialBlobSize;
        }
        if (user) w_copy(user, user_cap, cred->UserName ? cred->UserName : L"");
        if (persist) *persist = cred->Persist;
    }
    // Vùng nhớ CredReadW cấp đang giữ một bản sao token: xóa trước khi trả lại hệ thống.
    if (cred->CredentialBlob) SecureZeroMemory(cred->CredentialBlob, cred->CredentialBlobSize);
    CredFree(cred);
    return result;
}

static Err write_cred(const WCHAR *target, const WCHAR *user, DWORD persist, const Secret *secret) {
    if (secret->len > SECRET_MAX) {
        g_last_error = ERROR_INVALID_PARAMETER;
        return ERR_CRED;
    }
    CREDENTIALW cred;
    memset(&cred, 0, sizeof(cred));
    cred.Type = CRED_TYPE_GENERIC;
    cred.TargetName = (LPWSTR)target;
    cred.UserName = (LPWSTR)user;
    cred.Persist = persist;
    cred.CredentialBlobSize = secret->len;
    cred.CredentialBlob = secret->len ? (LPBYTE)secret->bytes : NULL;
    if (!CredWriteW(&cred, 0)) {
        g_last_error = GetLastError();
        return ERR_CRED;
    }
    return ERR_OK;
}

static Err delete_cred(const WCHAR *target) {
    if (CredDeleteW(target, CRED_TYPE_GENERIC, 0)) return ERR_OK;
    DWORD code = GetLastError();
    if (code == ERROR_NOT_FOUND) return ERR_OK;
    g_last_error = code;
    return ERR_CRED;
}

// --- live: credential mà agy và Antigravity đang dùng ---

static Err win_read_live(void *ctx, Secret *out, bool *found) {
    const WinEnv *win = ctx;
    int r = read_cred(win->live_target, out, NULL, 0, NULL);
    *found = r > 0;
    return r < 0 ? ERR_CRED : ERR_OK;
}

// Ghi đúng byte của secret; giữ nguyên UserName và Persist của entry đang có (agy đặt sao để vậy).
static Err win_write_live(void *ctx, const Secret *secret) {
    const WinEnv *win = ctx;
    WCHAR user[CRED_MAX_USERNAME_LENGTH + 1];
    DWORD persist = CRED_PERSIST_LOCAL_MACHINE;
    int r = read_cred(win->live_target, NULL, user, COUNT_OF(user), &persist);
    if (r < 0) return ERR_CRED;
    if (r == 0) {
        w_copy(user, COUNT_OF(user), L"antigravity");
        persist = CRED_PERSIST_LOCAL_MACHINE;
    }
    return write_cred(win->live_target, user, persist, secret);
}

static Err win_clear_live(void *ctx) {
    const WinEnv *win = ctx;
    return delete_cred(win->live_target);
}

static void win_blockers(void *ctx, ProcList *out) {
    const WinEnv *win = ctx;
    running_blockers(win->roots, out);
}

// --- vault: snapshot theo tài khoản, namespace riêng của app ---

// Id được kiểm chặt trước khi ghép vào tên credential; lỗi không lặp lại id.
static bool vault_target(const WinEnv *win, const WCHAR *id, WCHAR *target, size_t cap) {
    return account_id_valid(id) && w_copy(target, cap, win->vault_prefix) && w_cat(target, cap, id);
}

static Err win_vault_put(void *ctx, const WCHAR *id, const Secret *secret) {
    WCHAR target[160];
    if (!vault_target(ctx, id, target, COUNT_OF(target))) return ERR_BAD_CREDENTIAL;
    return write_cred(target, L"ag-switcher", CRED_PERSIST_LOCAL_MACHINE, secret);
}

static Err win_vault_get(void *ctx, const WCHAR *id, Secret *out, bool *found) {
    WCHAR target[160];
    *found = false;
    if (!vault_target(ctx, id, target, COUNT_OF(target))) return ERR_BAD_CREDENTIAL;
    int r = read_cred(target, out, NULL, 0, NULL);
    *found = r > 0;
    return r < 0 ? ERR_CRED : ERR_OK;
}

static Err win_vault_delete(void *ctx, const WCHAR *id) {
    WCHAR target[160];
    if (!vault_target(ctx, id, target, COUNT_OF(target))) return ERR_BAD_CREDENTIAL;
    return delete_cred(target);
}

void cred_env_init(SwitchEnv *env, WinEnv *win) {
    env->ctx = win;
    env->read_live = win_read_live;
    env->write_live = win_write_live;
    env->clear_live = win_clear_live;
    env->blockers = win_blockers;
    env->vault_put = win_vault_put;
    env->vault_get = win_vault_get;
    env->vault_delete = win_vault_delete;
}
