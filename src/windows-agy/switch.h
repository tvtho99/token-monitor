// switch.h - giao dịch đổi tài khoản. CHỈ chạy từ click của user: không auto-switch, không
// watcher, không network. Thứ tự các bước giữ nguyên từ lõi Rust của bản Tauri trước đây.
#ifndef AGY_SWITCH_H
#define AGY_SWITCH_H
#include "base.h"
#include "procguard.h"
#include "store.h"

#define SECRET_MAX 2560 // = CRED_MAX_CREDENTIAL_BLOB_SIZE
// Slot backup tạm trong vault; sống sót nếu app chết giữa chừng.
#define BACKUP_SLOT STORE_RESERVED_ID

// Blob credential thô. Hàm nào giữ một Secret phải mem_wipe nó trước khi trả về.
typedef struct Secret {
    u8 bytes[SECRET_MAX];
    u32 len;
} Secret;

// Nơi lõi đọc/ghi credential. Bản thật: cred.c (Credential Manager) + procguard.
// Bản test: giả lập trong bộ nhớ. Mọi thao tác là local I/O.
typedef struct SwitchEnv {
    void *ctx;
    Err (*read_live)(void *ctx, Secret *out, bool *found);
    Err (*write_live)(void *ctx, const Secret *secret);
    Err (*clear_live)(void *ctx);
    void (*blockers)(void *ctx, ProcList *out);
    Err (*vault_put)(void *ctx, const WCHAR *id, const Secret *secret);
    Err (*vault_get)(void *ctx, const WCHAR *id, Secret *out, bool *found);
    Err (*vault_delete)(void *ctx, const WCHAR *id);
} SwitchEnv;

typedef enum LiveKind {
    LIVE_NONE,    // chưa login
    LIVE_UNKNOWN, // login của tài khoản chưa lưu trong app
    LIVE_KNOWN,   // login của một tài khoản đã lưu
    LIVE_BAD      // có credential nhưng không đọc được email
} LiveKind;

typedef struct LiveInfo {
    LiveKind kind;
    WCHAR email[EMAIL_CAP];   // với LIVE_UNKNOWN / LIVE_KNOWN
    WCHAR account_id[ID_CAP]; // với LIVE_KNOWN
} LiveInfo;

typedef struct SwitchResult {
    Err err;          // ERR_OK = đã chuyển
    Err cause;        // với ERR_SWITCH_FAILED: lỗi gốc (ERR_CRED, ERR_VERIFY...)
    bool rolled_back; // với ERR_SWITCH_FAILED: login cũ đã được khôi phục và kiểm lại
    ProcList blockers; // với ERR_BLOCKED
} SwitchResult;

// Email trong blob (field id_token_email). ERR_BAD_CREDENTIAL nếu blob không phải JSON UTF-8
// hoặc thiếu email. Thông báo lỗi không bao giờ mang nội dung blob.
Err identity_email(const Secret *secret, WCHAR *email, size_t cap);
// So email: bỏ khoảng trắng hai đầu, không phân biệt hoa thường ASCII.
bool same_account(const WCHAR *a, const WCHAR *b);

// Lưu login hiện tại thành tài khoản mới; email tự đọc từ blob.
Err switch_capture(const SwitchEnv *env, Store *store, const WCHAR *label, Plan plan, bool ownership_confirmed,
                   Account *out);
Err switch_capture_expected(const SwitchEnv *env, Store *store, const WCHAR *label, Plan plan,
                            bool ownership_confirmed, const WCHAR *email, Account *out);
Err switch_import_snapshot(const SwitchEnv *dst, Store *store, const SwitchEnv *source, const Account *account);
Err switch_read_live(const SwitchEnv *env, const Store *store, LiveInfo *live);
Err switch_check_target(const SwitchEnv *env, const Store *store, const WCHAR *target_id);
// Xác định tài khoản active theo email của login hiện tại (không so cả blob vì access token đổi mỗi giờ).
Err switch_reconcile(const SwitchEnv *env, Store *store, LiveInfo *live);
// Thứ tự: guard -> write-back -> backup -> ghi -> verify -> (rollback).
void switch_to(const SwitchEnv *env, Store *store, const WCHAR *target_id, SwitchResult *result);
// Remove the snapshot and its metadata. A vault deletion failure leaves the account retryable.
Err switch_remove(const SwitchEnv *env, Store *store, const WCHAR *account_id);

#endif
