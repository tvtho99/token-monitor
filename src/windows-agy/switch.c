#include "switch.h"
#include "json.h"
#include <ntsecapi.h>
#include <string.h>

static bool parse_secret(const Secret *secret, JsonVal *root) {
    return secret->len <= SECRET_MAX && json_parse((const char *)secret->bytes, secret->len, root);
}

static Err parse_identity(JsonVal root, WCHAR *email, size_t cap) {
    if (cap == 0) return ERR_BAD_CREDENTIAL;
    email[0] = 0;
    JsonVal value;
    int decoded = json_get(root, "id_token_email", &value) ? json_string(value, email, (int)cap) : -1;
    if (decoded > 0 && (size_t)decoded == w_len(email)) {
        w_trim(email);
        if (email[0]) return ERR_OK;
    }
    email[0] = 0;
    return ERR_BAD_CREDENTIAL;
}

Err identity_email(const Secret *secret, WCHAR *email, size_t cap) {
    if (cap == 0) return ERR_BAD_CREDENTIAL;
    email[0] = 0;
    JsonVal root;
    return parse_secret(secret, &root) ? parse_identity(root, email, cap) : ERR_BAD_CREDENTIAL;
}

static Err snapshot_email(const Secret *secret, WCHAR email[EMAIL_CAP]) {
    JsonVal root, token, refresh;
    if (!parse_secret(secret, &root) || !json_get(root, "token", &token) ||
        !json_get(token, "refresh_token", &refresh) ||
        json_type(refresh) != JSON_STRING || refresh.end - refresh.p <= 2) return ERR_BAD_CREDENTIAL;
    return parse_identity(root, email, EMAIL_CAP);
}

bool same_account(const WCHAR *a, const WCHAR *b) {
    while (w_is_space(*a)) a++;
    while (w_is_space(*b)) b++;
    size_t a_len = w_len(a);
    size_t b_len = w_len(b);
    while (a_len && w_is_space(a[a_len - 1])) a_len--;
    while (b_len && w_is_space(b[b_len - 1])) b_len--;
    if (a_len != b_len) return false;
    for (size_t i = 0; i < a_len; i++) {
        if (w_lower_ascii(a[i]) != w_lower_ascii(b[i])) return false;
    }
    return true;
}

static bool secret_equal(const Secret *a, const Secret *b) {
    return a->len == b->len && memcmp(a->bytes, b->bytes, a->len) == 0;
}

// UUID v4 chữ thường từ bộ sinh số ngẫu nhiên của hệ thống.
static bool new_account_id(WCHAR out[ID_CAP]) {
    static const WCHAR HEX[] = L"0123456789abcdef";
    u8 bytes[16];
    if (!RtlGenRandom(bytes, sizeof(bytes))) return false;
    bytes[6] = (u8)((bytes[6] & 0x0F) | 0x40);
    bytes[8] = (u8)((bytes[8] & 0x3F) | 0x80);
    int n = 0;
    for (int i = 0; i < 16; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) out[n++] = L'-';
        out[n++] = HEX[bytes[i] >> 4];
        out[n++] = HEX[bytes[i] & 15];
    }
    out[n] = 0;
    return true;
}

static void now_iso(WCHAR out[TIME_CAP]) {
    time_format_iso(time_now_ms(), out);
}

static const Account *find_by_email(const Store *store, const WCHAR *email) {
    for (int i = 0; i < store->state.count; i++) {
        if (same_account(store->state.accounts[i].email, email)) return &store->state.accounts[i];
    }
    return NULL;
}

static Err save_snapshot(const SwitchEnv *env, Store *store, Account *account, const Secret *secret) {
    if (find_by_email(store, account->email)) return ERR_DUPLICATE;
    if (store->state.count >= STORE_MAX_ACCOUNTS) return ERR_FULL;
    if (!new_account_id(account->id)) return ERR_IO;

    Err err = env->vault_put(env->ctx, account->id, secret);
    if (err == ERR_OK) {
        err = store_add(store, account);
        if (err != ERR_OK) env->vault_delete(env->ctx, account->id);
    }
    return err;
}

Err switch_capture_expected(const SwitchEnv *env, Store *store, const WCHAR *label, Plan plan,
                            bool ownership_confirmed, const WCHAR *email, Account *out) {
    if (!ownership_confirmed) return ERR_OWNERSHIP;

    Account account = {0};
    if (!w_copy(account.label, LABEL_CAP, label)) return ERR_INVALID;
    w_trim(account.label);
    if (!account.label[0]) return ERR_INVALID;

    Secret live = {0};
    bool found = false;
    Err err = env->read_live(env->ctx, &live, &found);
    if (err == ERR_OK && !found) err = ERR_NOT_FOUND;
    if (err == ERR_OK) err = snapshot_email(&live, account.email);
    if (err == ERR_OK && email && !same_account(email, account.email)) err = ERR_OAUTH_REQUIRED;
    if (err == ERR_OK) {
        if (email) w_copy(account.email, EMAIL_CAP, email);
        account.plan = plan;
        account.ownership_confirmed = true;
        now_iso(account.created_at);
        err = save_snapshot(env, store, &account, &live);
    }
    mem_wipe(&live, sizeof(live));
    if (err == ERR_OK && out) *out = account;
    return err;
}

Err switch_capture(const SwitchEnv *env, Store *store, const WCHAR *label, Plan plan, bool ownership_confirmed,
                   Account *out) {
    return switch_capture_expected(env, store, label, plan, ownership_confirmed, NULL, out);
}

Err switch_import_snapshot(const SwitchEnv *dst, Store *store, const SwitchEnv *source, const Account *account) {
    if (!account || !account->ownership_confirmed) return ERR_OWNERSHIP;
    if (find_by_email(store, account->email)) return ERR_DUPLICATE;

    Secret snapshot = {0};
    bool found = false;
    Err err = source->vault_get(source->ctx, account->id, &snapshot, &found);
    if (err == ERR_OK && !found) err = ERR_NOT_FOUND;
    WCHAR email[EMAIL_CAP];
    if (err == ERR_OK &&
        (snapshot_email(&snapshot, email) != ERR_OK || !same_account(email, account->email))) {
        err = ERR_BAD_CREDENTIAL;
    }
    if (err == ERR_OK) {
        Account copy = *account;
        w_trim(copy.email);
        w_trim(copy.label);
        if (!copy.label[0]) w_copy(copy.label, LABEL_CAP, copy.email);
        err = save_snapshot(dst, store, &copy, &snapshot);
    }
    mem_wipe(&snapshot, sizeof(snapshot));
    return err;
}

Err switch_read_live(const SwitchEnv *env, const Store *store, LiveInfo *info) {
    memset(info, 0, sizeof(*info));
    info->kind = LIVE_NONE;
    Secret live = {0};
    bool found = false;
    Err err = env->read_live(env->ctx, &live, &found);
    if (err == ERR_OK && found) {
        if (snapshot_email(&live, info->email) != ERR_OK) {
            info->kind = LIVE_BAD;
        } else {
            const Account *account = find_by_email(store, info->email);
            info->kind = account ? LIVE_KNOWN : LIVE_UNKNOWN;
            if (account) w_copy(info->account_id, ID_CAP, account->id);
        }
    }
    mem_wipe(&live, sizeof(live));
    return err;
}

Err switch_reconcile(const SwitchEnv *env, Store *store, LiveInfo *info) {
    Err err = switch_read_live(env, store, info);
    return err == ERR_OK ? store_set_active(store, info->account_id) : err;
}

// Ghi snapshot vào chỗ live rồi đọc lại so từng byte.
static Err write_and_verify(const SwitchEnv *env, const Secret *snapshot) {
    Err err = env->write_live(env->ctx, snapshot);
    if (err != ERR_OK) return err;
    Secret after;
    bool found = false;
    err = env->read_live(env->ctx, &after, &found);
    if (err == ERR_OK && (!found || !secret_equal(&after, snapshot))) err = ERR_VERIFY;
    mem_wipe(&after, sizeof(after));
    return err;
}

// Đưa live về trạng thái trước switch và kiểm lại. true = đã về đúng.
static bool rollback(const SwitchEnv *env, const Secret *original) {
    Secret now;
    bool found = false;
    bool restored;
    if (original) {
        restored = env->write_live(env->ctx, original) == ERR_OK &&
                   env->read_live(env->ctx, &now, &found) == ERR_OK && found && secret_equal(&now, original);
    } else {
        restored = env->clear_live(env->ctx) == ERR_OK && env->read_live(env->ctx, &now, &found) == ERR_OK && !found;
    }
    mem_wipe(&now, sizeof(now));
    if (restored) env->vault_delete(env->ctx, BACKUP_SLOT);
    return restored;
}

static Err check_backup(const SwitchEnv *env) {
    Secret backup = {0};
    bool found = false;
    Err err = env->vault_get(env->ctx, BACKUP_SLOT, &backup, &found);
    mem_wipe(&backup, sizeof(backup));
    return err == ERR_OK && found ? ERR_PENDING_BACKUP : err;
}

static Err read_snapshot(const SwitchEnv *env, const Account *target, Secret *snapshot) {
    if (!target) return ERR_NOT_FOUND;
    if (!target->ownership_confirmed) return ERR_OWNERSHIP;
    bool found = false;
    Err err = env->vault_get(env->ctx, target->id, snapshot, &found);
    if (err != ERR_OK) return err;
    if (!found) return ERR_NOT_FOUND;
    WCHAR email[EMAIL_CAP];
    if (snapshot_email(snapshot, email) != ERR_OK || !same_account(email, target->email)) {
        return ERR_BAD_CREDENTIAL;
    }
    return ERR_OK;
}

Err switch_check_target(const SwitchEnv *env, const Store *store, const WCHAR *target_id) {
    Err err = check_backup(env);
    Secret snapshot = {0};
    if (err == ERR_OK) err = read_snapshot(env, store_get(store, target_id), &snapshot);
    mem_wipe(&snapshot, sizeof(snapshot));
    return err;
}

void switch_to(const SwitchEnv *env, Store *store, const WCHAR *target_id, SwitchResult *result) {
    WCHAR to_id[ID_CAP];
    memset(result, 0, sizeof(*result));
    if (!w_copy(to_id, ID_CAP, target_id)) {
        result->err = ERR_NOT_FOUND;
        return;
    }

    env->blockers(env->ctx, &result->blockers);
    if (result->blockers.scan_failed || result->blockers.total > 0) {
        result->err = ERR_BLOCKED;
        return;
    }
    const Account *target = store_get(store, to_id);
    if (!target) {
        result->err = ERR_NOT_FOUND;
        return;
    }

    Secret snapshot = {0};
    Secret live = {0};
    bool has_live = false;
    Err err = check_backup(env);
    if (err != ERR_OK) goto done;
    err = read_snapshot(env, target, &snapshot);
    if (err != ERR_OK) goto done;
    err = env->read_live(env->ctx, &live, &has_live);
    if (err != ERR_OK) goto done;

    // A manual login can change which stored account owns the live credential.
    WCHAR email[EMAIL_CAP];
    if (has_live && snapshot_email(&live, email) == ERR_OK) {
        const Account *active = find_by_email(store, email);
        if (active && active->ownership_confirmed) {
            err = env->vault_put(env->ctx, active->id, &live);
            if (err != ERR_OK) goto done;
            if (w_eq(active->id, to_id)) snapshot = live;
        }
    }

    // An empty backup also protects the prior state in which no live login existed.
    err = env->vault_put(env->ctx, BACKUP_SLOT, &live);
    if (err != ERR_OK) goto done;

    env->blockers(env->ctx, &result->blockers);
    if (result->blockers.scan_failed || result->blockers.total > 0) {
        err = env->vault_delete(env->ctx, BACKUP_SLOT) == ERR_OK ? ERR_BLOCKED : ERR_PENDING_BACKUP;
        goto done;
    }

    err = write_and_verify(env, &snapshot);
    if (err != ERR_OK) {
        result->cause = err;
        result->rolled_back = rollback(env, has_live ? &live : NULL);
        err = ERR_SWITCH_FAILED;
        goto done;
    }

    // The active credential is already verified. Report any following error as a partial success.
    Err cleanup = env->vault_delete(env->ctx, BACKUP_SLOT);
    WCHAR now[TIME_CAP];
    now_iso(now);
    if (store_set_switched(store, to_id, now) != ERR_OK || cleanup != ERR_OK) {
        err = ERR_METADATA_AFTER_SWITCH;
    }

done:
    mem_wipe(&snapshot, sizeof(snapshot));
    mem_wipe(&live, sizeof(live));
    result->err = err;
}

Err switch_remove(const SwitchEnv *env, Store *store, const WCHAR *account_id) {
    WCHAR id[ID_CAP];
    if (!w_copy(id, ID_CAP, account_id) || !store_get(store, id)) return ERR_NOT_FOUND;

    Secret snapshot = {0};
    bool found = false;
    Err err = env->vault_get(env->ctx, id, &snapshot, &found);
    if (err == ERR_OK && found) err = env->vault_delete(env->ctx, id);
    if (err == ERR_OK) {
        err = store_remove(store, id);
        if (err != ERR_OK && found && env->vault_put(env->ctx, id, &snapshot) != ERR_OK) err = ERR_CRED;
    }
    mem_wipe(&snapshot, sizeof(snapshot));
    return err;
}
